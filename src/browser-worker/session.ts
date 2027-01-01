import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Browser, BrowserContext, Page, Request, Route } from 'playwright'
import { sha256 } from '../shared/ids.ts'
import type { Logger } from '../shared/logger.ts'
import { orderSummarySchema, type OrderSummary, type Site } from '../shared/sites.ts'
import type { ActionResult, WorkerAction } from '../shared/worker-protocol.ts'
import { createGuard, type Verdict } from './guard.ts'
import { UNTRUSTED_NOTICE, injectionWarnings, scrub, truncate } from './sanitize.ts'
import { collectSnapshot } from './snapshot.ts'

export type ConsumeApproval = (sessionId: string, summaryHash: string) => Promise<{ allowed: boolean; reason: string }>

type Blocked = NonNullable<ActionResult['blocked']>[number]
type TransactionEvent = NonNullable<ActionResult['transaction']>
type RejectReason = Extract<Verdict, { allow: false }>['reason']

/** Whole sign-in, kept under the broker's WORKER_TIMEOUT_MS so the broker learns the outcome. */
const LOGIN_BUDGET_MS = 40_000
/** How long an action waits for the background requests it caused; a long poll or event stream never finishes. */
const BACKGROUND_SETTLE_MS = 2000

async function track<T>(set: Set<Promise<unknown>>, work: Promise<T>): Promise<T> {
  const settled = work.then(() => undefined, () => undefined)
  set.add(settled)
  void settled.then(() => set.delete(settled))
  return work
}

/** Canonical hash of what the user is shown, so approval binds to the exact order. */
const hashSummary = (summary: OrderSummary) => sha256(JSON.stringify(orderSummarySchema.parse(summary)))

export class BrowserSession {
  readonly id: string
  readonly site: Site
  private readonly context: BrowserContext
  private readonly page: Page
  private readonly refAttr = `data-av-${randomBytes(6).toString('hex')}`
  private readonly secrets = new Set<string>()
  private readonly guard: (url: string, method: string) => Promise<Verdict>
  private readonly consume: ConsumeApproval
  private readonly log: Logger
  /** Policy decisions and main-frame navigations. Every action waits for these. */
  private readonly pending = new Set<Promise<unknown>>()
  /** Sub-resource responses requested since the current action began. */
  private readonly background = new Set<Promise<unknown>>()
  private blocked: Blocked[] = []
  private transaction: TransactionEvent | undefined
  /** Order summary read just before the current action; the page DOM is unreadable mid-navigation. */
  private summaryBeforeAction: OrderSummary | undefined
  private navigationBlocked = false
  private queue: Promise<unknown> = Promise.resolve()
  private expiryTimer: NodeJS.Timeout | undefined
  closed = false

  private constructor(id: string, site: Site, context: BrowserContext, page: Page, consume: ConsumeApproval, log: Logger) {
    this.id = id
    this.site = site
    this.context = context
    this.page = page
    this.guard = createGuard(site)
    this.consume = consume
    this.log = log
  }

  static async open(browser: Browser, id: string, site: Site, expiresAt: number, consume: ConsumeApproval, log: Logger, onExpire: () => void) {
    const context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block', // service workers would bypass request routing
      viewport: { width: 1280, height: 900 },
      locale: 'en-GB',
    })
    try {
      const page = await context.newPage()
      const session = new BrowserSession(id, site, context, page, consume, log)
      await context.route('**/*', (route) => session.onRequest(route))
      await session.vetRedirectHops()
      await context.routeWebSocket(/.*/, async (ws) => {
        if ((await session.guard(ws.url().replace(/^ws/, 'http'), 'GET')).allow === true) ws.connectToServer()
        else ws.close()
      })
      // Single tab: no popups, no window.open escapes. Both calls reject if the target is already gone.
      context.on('page', (p) => { if (p !== page) p.close().catch(() => undefined) })
      page.on('dialog', (d) => { d.dismiss().catch(() => undefined) })
      session.setExpiry(expiresAt, onExpire)
      return session
    } catch (err) {
      await context.close().catch(() => undefined)
      throw err
    }
  }

  setExpiry(expiresAt: number, onExpire: () => void) {
    clearTimeout(this.expiryTimer)
    this.expiryTimer = setTimeout(onExpire, Math.max(0, expiresAt - Date.now()))
    this.expiryTimer.unref()
  }

  /** False for sub-resources, iframes and popups. `frame()` throws for a popup whose page does not exist yet. */
  private isMainNavigation(request: Request) {
    try {
      return request.isNavigationRequest() && request.frame() === this.page.mainFrame()
    } catch {
      return false
    }
  }

  private isPopup(request: Request) {
    try {
      return request.frame().page() !== this.page
    } catch {
      return true
    }
  }

  /** Must never reject: Playwright does not await it, so a rejection would take the whole worker down. */
  private async onRequest(route: Route) {
    try {
      const respond = await track(this.pending, this.decide(route))
      await track(this.isMainNavigation(route.request()) ? this.pending : this.background, respond())
    } catch {
      this.log.warn({ sessionId: this.id }, 'request handling failed')
      await route.abort('failed').catch(() => undefined)
    }
  }

  /** Applies the policy and returns how to answer the request. */
  private async decide(route: Route): Promise<() => Promise<void>> {
    const request = route.request()
    if (this.isPopup(request)) return () => this.reject(route, request.url(), 'popup_blocked')
    const verdict = await this.guard(request.url(), request.method())
    if (verdict.allow === 'transaction') {
      // Only a top-level navigation started during an agent action may spend an approval, not page scripts or prefetches.
      const summary = this.isMainNavigation(request) ? this.summaryBeforeAction : undefined
      const decision = summary ? await this.consume(this.id, hashSummary(summary)) : { allowed: false, reason: 'order_summary_unreadable' }
      this.transaction = { status: decision.allowed ? 'submitted' : 'blocked', reason: decision.reason }
      this.log.info({ sessionId: this.id, allowed: decision.allowed, reason: decision.reason }, 'transaction boundary reached')
      return () => (decision.allowed ? this.forward(route) : this.block(route))
    }
    if (verdict.allow === true) return () => this.forward(route)
    return () => this.reject(route, request.url(), verdict.reason)
  }

  private reject(route: Route, url: string, reason: RejectReason) {
    this.report(url, reason, route.request().isNavigationRequest())
    return this.block(route)
  }

  private report(url: string, reason: RejectReason, isNavigation: boolean) {
    if (isNavigation) this.blocked.push({ url: new URL(url).origin, reason })
    // An order that was already submitted stays submitted, even if the page it redirects to is blocked.
    if (reason === 'manual_checkout_required') this.transaction ??= { status: 'blocked', reason }
  }

  /**
   * Playwright routes the first request of a redirect chain and lets the browser follow the rest
   * unseen. A CDP listener on the same page is told about every hop, so each one is checked here.
   * If a check fails to complete, the hop stays paused rather than being let through.
   */
  private async vetRedirectHops() {
    const cdp = await this.context.newCDPSession(this.page)
    cdp.on('Fetch.requestPaused', ({ requestId, request, redirectedRequestId, resourceType }) => {
      const vet = async () => {
        const verdict = redirectedRequestId ? await this.guard(request.url, request.method) : { allow: true as const }
        if (verdict.allow === true) return cdp.send('Fetch.continueRequest', { requestId })
        const isNavigation = resourceType === 'Document'
        this.report(request.url, verdict.allow === 'transaction' ? 'manual_checkout_required' : verdict.reason, isNavigation)
        if (isNavigation) this.navigationBlocked = true
        return cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      }
      track(this.pending, vet()).catch(() => undefined)
    })
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  }

  /** Fetched with redirects disabled so the first Location is checked before the browser sees it. */
  private async forward(route: Route) {
    if (route.request().url().startsWith('data:')) return route.continue()
    const response = await route.fetch({ maxRedirects: 0 }).catch(() => undefined)
    if (!response) return route.abort('failed')
    const location = response.headers()['location']
    const status = response.status()
    if (status >= 300 && status < 400 && location) {
      const target = URL.parse(location, route.request().url())?.href
      if (!target) return route.abort('failed')
      const verdict = await this.guard(target, status === 307 || status === 308 ? route.request().method() : 'GET')
      if (verdict.allow !== true) return this.reject(route, target, verdict.allow === 'transaction' ? 'manual_checkout_required' : verdict.reason)
    }
    return route.fulfill({ response })
  }

  private block(route: Route) {
    if (this.isMainNavigation(route.request())) this.navigationBlocked = true
    return route.abort('blockedbyclient')
  }

  /** A blocked main-frame navigation lands on Chromium's error page; step back to where the agent was. */
  private async recoverFromBlockedNavigation() {
    if (!this.navigationBlocked) return
    this.navigationBlocked = false
    const onErrorPage = await this.page.waitForURL((u) => u.protocol === 'chrome-error:', { timeout: 2000 }).then(() => true, () => false)
    if (onErrorPage) await this.page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined)
  }

  /** Serialise operations per session so concurrent tool calls cannot interleave on one page. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => undefined)
    return next
  }

  async login(username: string, password: string): Promise<boolean> {
    const { login, origin } = this.site
    const deadline = Date.now() + LOGIN_BUDGET_MS
    const within = (max = LOGIN_BUDGET_MS) => ({ timeout: Math.max(1, Math.min(max, deadline - Date.now())) })
    const onSiteOrigin = () => new URL(this.page.url()).origin === origin
    this.secrets.add(password)
    let step = 'open login page'
    try {
      await this.page.goto(login.url, { waitUntil: 'domcontentloaded', ...within() })
      if (!onSiteOrigin()) return false
      step = 'fill username'
      await this.page.fill(login.username, username, within())
      step = 'fill password'
      // The handle belongs to the document checked here, so a navigation in between cannot receive the password.
      const field = await this.page.waitForSelector(login.password, within())
      if (!onSiteOrigin()) return false
      await field.fill(password, within())
      // Playwright no longer throws when a field refuses the value (e.g. a date input), so confirm it took it.
      if (await field.inputValue(within()) !== password) throw new Error('password field did not accept the value')
      step = 'submit'
      await this.page.click(login.submit, within())
      step = 'wait for successPath'
      const success = new RegExp(login.successPath)
      await this.page.waitForURL((u) => u.origin === origin && success.test(u.pathname), within(15_000))
      return true
    } catch {
      // Playwright quotes typed values in its error text, so the error itself must never be logged or rethrown.
      this.log.warn({ sessionId: this.id, site: this.site.id, step }, 'sign-in failed')
      return false
    }
  }

  private async locate(ref: string) {
    const locator = this.page.locator(`[${this.refAttr}="${ref}"]`)
    if (await locator.count() !== 1) throw new Error(`Unknown ref ${ref}; take a new browser_snapshot`)
    return locator
  }

  private onCheckoutPage(): boolean {
    const url = new URL(this.page.url())
    return Boolean(this.site.checkout) && url.origin === this.site.origin && new RegExp(this.site.checkout?.pagePath ?? '$^').test(url.pathname)
  }

  private async readOrderSummary(): Promise<OrderSummary> {
    const checkout = this.site.checkout
    if (!checkout) throw new Error('This site has no verified checkout adapter; checkout must be completed manually by the user.')
    if (!this.onCheckoutPage()) throw new Error('Not on the checkout page')
    const s = checkout.summary
    const text = (selector: string) => this.page.locator(selector).first().innerText({ timeout: 2000 }).then((t) => t.trim())
    const items = await this.page.locator(s.item).evaluateAll((nodes, sel) => nodes.map((n) => {
      const pick = (q: string) => n.querySelector(q)?.textContent?.trim() ?? ''
      return { name: pick(sel.name), variant: pick(sel.variant), quantity: pick(sel.quantity), unitPrice: pick(sel.unitPrice) }
    }), s)
    return orderSummarySchema.parse({
      merchant: this.site.name, items,
      shipping: await text(s.shipping), total: await text(s.total), currency: await text(s.currency),
      address: await text(s.address), paymentMethod: await text(s.paymentMethod),
    })
  }

  private async snapshot() {
    const raw = await this.page.evaluate(collectSnapshot, this.refAttr)
    const cookies = (await this.context.cookies()).map((c) => c.value)
    const secrets = [...this.secrets, ...cookies]
    // Scrub before shortening: a secret cut in half no longer matches.
    const safe = (value: string, max: number) => scrub(value, secrets).slice(0, max)
    const elements = raw.elements.map((e) => ({
      ...e,
      name: safe(e.name, 120),
      ...(e.href && { href: safe(e.href, 300) }),
      ...(e.options && { options: e.options.map((o) => safe(o, 120)) }),
      ...(e.selected && { selected: safe(e.selected, 120) }),
    }))
    return { untrusted: true, notice: UNTRUSTED_NOTICE, warnings: injectionWarnings(raw.text), title: safe(raw.title, 200), url: scrub(raw.url, secrets), text: truncate(scrub(raw.text, secrets)), elements }
  }

  async act(action: WorkerAction): Promise<ActionResult> {
    this.blocked = []
    this.transaction = undefined
    this.background.clear()
    this.summaryBeforeAction = this.onCheckoutPage() ? await this.readOrderSummary().catch(() => undefined) : undefined
    const extra: Partial<ActionResult> = {}
    switch (action.type) {
      case 'navigate': await this.page.goto(action.url, { waitUntil: 'domcontentloaded' }).catch(this.ignoreAborted); break
      case 'click': await (await this.locate(action.ref)).click({ timeout: 5000 }); break
      case 'fill': await (await this.locate(action.ref)).fill(action.text, { timeout: 5000 }); break
      case 'select': await (await this.locate(action.ref)).selectOption({ label: action.option }, { timeout: 5000 }); break
      case 'scroll': await this.page.mouse.wheel(0, action.direction === 'down' ? action.amount : -action.amount); break
      case 'back': await this.page.goBack({ waitUntil: 'domcontentloaded' }).catch(this.ignoreAborted); break
      case 'wait':
        if (action.text) await this.page.getByText(action.text).first().waitFor({ timeout: action.timeoutMs })
        else await this.page.waitForLoadState('networkidle', { timeout: action.timeoutMs }).catch(() => undefined)
        break
      case 'snapshot': extra.snapshot = await this.snapshot(); break
      case 'screenshot':
        if (!this.site.screenshots) throw new Error('Screenshots are disabled for this site')
        extra.screenshot = (await this.page.screenshot({ mask: [this.page.locator('input, textarea, select')], animations: 'disabled' })).toString('base64')
        break
      case 'order_summary':
        extra.orderSummary = await this.readOrderSummary()
        extra.summaryHash = hashSummary(extra.orderSummary)
        break
    }
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined)
    await Promise.all(this.pending)
    await Promise.race([Promise.all(this.background), sleep(BACKGROUND_SETTLE_MS, undefined, { ref: false })])
    await Promise.all(this.pending)
    this.summaryBeforeAction = undefined
    await this.recoverFromBlockedNavigation()
    return {
      url: scrub(this.page.url(), this.secrets), title: scrub(await this.page.title().catch(() => ''), this.secrets),
      ...(this.blocked.length ? { blocked: this.blocked } : {}),
      ...(this.transaction ? { transaction: this.transaction } : {}),
      ...extra,
    }
  }

  /** goto() rejects when the guard answers 204 or aborts; the blocked list already reports why. */
  private readonly ignoreAborted = (err: unknown) => {
    if (!/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(String(err))) throw err
  }

  async close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.expiryTimer)
    this.secrets.clear()
    await this.context.close().catch(() => undefined)
  }
}
