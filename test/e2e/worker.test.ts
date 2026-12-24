/** Drives the worker directly against a hostile site, for behaviour the mock shop has no pages for. */
import { createServer } from 'node:http'
import { Writable } from 'node:stream'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createWorker } from '../../src/browser-worker/worker.ts'
import { listen, postJson } from '../../src/shared/http.ts'
import type { ActionResult, WorkerAction } from '../../src/shared/worker-protocol.ts'

const PASSWORD = 'correct-horse-battery-staple-42'
const COOKIE = 'c00kie'.repeat(8)
const TOKEN = 'worker-token'
const hits: string[] = []
const logLines: string[] = []

const outside = createServer((_req, res) => { hits.push('outside'); res.end('outside') })
const outsideOrigin = `http://127.0.0.1:${await listen(outside, 0, '127.0.0.1')}`
const twoHops = (to: string) => `/redirect?to=${encodeURIComponent(`/redirect?to=${encodeURIComponent(to)}`)}`

const pages: Record<string, string> = {
  '/login': '<input id="user"><input id="pass" type="date"><button id="go">Sign in</button>', // a date field rejects the password at once
  '/links': `<a href="${twoHops(`${outsideOrigin}/`)}">Hop out</a><a href="${outsideOrigin}/" target="_blank">New tab</a>`,
  '/pay': '<form method="post" action="/redirect307"><button>Continue</button></form>',
  '/subresource': `<img src="${twoHops('/order')}">`,
  '/stream': '<p>Live</p><script>fetch("/never-answers")</script>',
  '/secrets': `<a href="/${'x'.repeat(260)}${COOKIE}">Long link</a><select aria-label="Pick"><option>${COOKIE}</option></select>`,
  '/final': '<p>Arrived</p>',
}
const site = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://site')
  hits.push(`${req.method} ${url.pathname}`)
  if (url.pathname === '/never-answers') return
  if (url.pathname === '/redirect') return res.writeHead(302, { location: url.searchParams.get('to') ?? '/' }).end()
  if (url.pathname === '/redirect307') return res.writeHead(307, { location: '/payment/charge' }).end()
  res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${COOKIE}; HttpOnly; Path=/` }).end(`<!doctype html><body>${pages[url.pathname] ?? ''}</body>`)
})
const origin = `http://127.0.0.1:${await listen(site, 0, '127.0.0.1')}`

const checkout = {
  pagePath: '^/checkout$', submitPath: '^/order$',
  summary: Object.fromEntries(['item', 'name', 'variant', 'quantity', 'unitPrice', 'shipping', 'total', 'currency', 'address', 'paymentMethod'].map((k) => [k, `#${k}`])),
}

let worker: Awaited<ReturnType<typeof createWorker>>
let base: string
let sessionId: string
const post = <T>(path: string, body: object) => postJson<T>(`${base}${path}`, body, { 'x-av-worker-token': TOKEN })
const act = (action: WorkerAction) => post<ActionResult & { snapshot?: { elements: { ref: string; name: string }[] } }>('/sessions/action', { sessionId, action })
const visit = (path: string) => act({ type: 'navigate', url: `${origin}${path}` })
async function click(name: string) {
  const element = (await act({ type: 'snapshot' })).snapshot?.elements.find((e) => e.name === name)
  if (!element) throw new Error(`No element ${name}`)
  return act({ type: 'click', ref: element.ref })
}

beforeAll(async () => {
  const log = pino({ level: 'debug' }, new Writable({ write(chunk, _enc, cb) { logLines.push(String(chunk)); cb() } }))
  worker = await createWorker({ token: TOKEN, brokerInternalUrl: 'http://127.0.0.1:1', log, maxSessions: 32 })
  base = `http://127.0.0.1:${await listen(worker.server, 0, '127.0.0.1')}`
})
afterAll(async () => {
  await worker.shutdown()
  site.closeAllConnections()
  site.close()
  outside.close()
})
beforeEach(async (ctx) => {
  hits.length = 0
  sessionId = ctx.task.id
  await post('/sessions/open', {
    sessionId, expiresAt: Date.now() + 60_000,
    site: { id: 'hostile', name: 'Hostile', origin, allowPrivateNetwork: true, checkout, login: { url: `${origin}/login`, username: '#user', password: '#pass', submit: '#go', successPath: '^/final$' } },
  })
})

describe('redirect chains', () => {
  it('checks every hop of a navigation, not only the first', async () => {
    const blocked = [{ url: outsideOrigin, reason: 'origin_not_allowed' }]
    expect((await visit(twoHops(`${outsideOrigin}/`))).blocked).toEqual(blocked)
    await visit('/links')
    const clicked = await click('Hop out')
    expect(clicked.blocked).toEqual(blocked)
    expect(clicked.url).toBe(`${origin}/links`)
    expect(hits).not.toContain('outside')
  })

  it('a sub-resource cannot reach the order endpoint through a chain', async () => {
    await visit('/subresource')
    await act({ type: 'wait', timeoutMs: 1000 })
    expect(hits.filter((h) => h === 'GET /redirect')).toHaveLength(2)
    expect(hits).not.toContain('GET /order')
  })

  it('follows a chain that stays on the allowlist', async () => {
    expect((await visit(twoHops('/final'))).url).toBe(`${origin}/final`)
  })

  it('a redirect that repeats a POST cannot reach a checkout path', async () => {
    await visit('/pay')
    expect((await click('Continue')).transaction).toEqual({ status: 'blocked', reason: 'manual_checkout_required' })
    expect(hits).not.toContain('POST /payment/charge')
  })
})

it('a link that opens a new tab is blocked and reported, and the worker keeps running', async () => {
  await visit('/links')
  expect((await click('New tab')).blocked).toEqual([{ url: outsideOrigin, reason: 'popup_blocked' }])
  expect(hits).not.toContain('outside')
  expect((await visit('/final')).url).toBe(`${origin}/final`)
})

it('a request that never finishes does not stall later actions', async () => {
  await visit('/stream')
  const started = Date.now()
  await act({ type: 'snapshot' })
  expect(Date.now() - started).toBeLessThan(1500)
})

it('a sign-in that breaks while typing the password never logs or returns it', async () => {
  expect(await post('/sessions/login', { sessionId, username: 'user', password: PASSWORD })).toEqual({ ok: false })
  expect(logLines.join('')).toContain('fill password')
  expect(logLines.join('')).not.toContain(PASSWORD)
})

it('redacts cookies in option labels and in links long enough to be cut', async () => {
  await visit('/secrets')
  expect(JSON.stringify(await act({ type: 'snapshot' }))).not.toContain(COOKIE.slice(0, 12))
})
