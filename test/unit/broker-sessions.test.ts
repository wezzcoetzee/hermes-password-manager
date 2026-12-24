import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pino } from 'pino'
import { beforeEach, expect, it, vi } from 'vitest'
import { createAudit } from '../../src/broker/audit.ts'
import { openDb, type Db } from '../../src/broker/db.ts'
import { createBroker, type Broker } from '../../src/broker/service.ts'
import { loadSites } from '../../src/shared/sites.ts'
import { DISCORD_TOKEN, OWNER_DISCORD_ID } from '../fake-discord.ts'

const root = join(import.meta.dirname, '../..')
const agent = { id: 'agt', name: 'hermes' }
const page = { url: 'http://mock-shop:4000/', title: '' }
const worker = { open: vi.fn(), login: vi.fn(), extend: vi.fn(), act: vi.fn(), close: vi.fn(), closeAll: vi.fn() }
const helper = { approveLogin: vi.fn(), approveTransaction: vi.fn() }
let db: Db
let broker: Broker

beforeEach(() => {
  vi.resetAllMocks()
  worker.act.mockResolvedValue(page)
  worker.close.mockResolvedValue({})
  helper.approveLogin.mockResolvedValue({ decision: 'approved', credential: { username: 'u', password: 'p' } })
  db = openDb(':memory:', join(root, 'migrations'))
  db.exec(`INSERT INTO agents VALUES ('agt', 'hermes', 'hash', 0, 0);
    INSERT INTO accounts VALUES ('acc', 'test-shop', 'u', 'Shop', 60, 0);
    INSERT INTO grants (agent_id, account_id) VALUES ('agt', 'acc')`)
  broker = createBroker({ db, sites: loadSites(join(root, 'sites')), helper, worker, chat: { approveLogin: vi.fn() }, audit: createAudit(db, pino({ level: 'silent' })) })
})

const open = async () => ((await broker.handlers.browser_navigate(agent, { url: page.url })) as { sessionId: string }).sessionId
const login = (sessionId: string) => broker.handlers.request_login(agent, { sessionId, accountId: 'acc', durationMinutes: 5 })
const states = () => db.prepare('SELECT state FROM sessions').all().map((r) => r.state)

it.each([
  ['fails', () => worker.login.mockResolvedValue({ ok: false })],
  ['times out', () => worker.login.mockRejectedValue(new DOMException('timed out', 'TimeoutError'))],
])('a sign-in that %s closes the session, since the site may have accepted it', async (_name, arrange) => {
  arrange()
  const sessionId = await open()
  expect(await login(sessionId)).toMatchObject({ status: 'login_failed' })
  expect(states()).toEqual(['revoked'])
  expect(worker.close).toHaveBeenCalledWith(sessionId)
})

it('a grant revoked while the prompt was open stops the password reaching the browser', async () => {
  helper.approveLogin.mockImplementation(async () => {
    db.exec('DELETE FROM grants')
    return { decision: 'approved', credential: { username: 'u', password: 'p' } }
  })
  await expect(login(await open())).rejects.toThrow(/revoked/)
  expect(worker.login).not.toHaveBeenCalled()
})

it('a first navigation that fails frees its browser slot', async () => {
  worker.act.mockRejectedValue(new Error('site down'))
  await expect(open()).rejects.toThrow('site down')
  expect(states()).toEqual(['revoked'])
  expect(worker.close).toHaveBeenCalledOnce()
})

it('new grants default to chat approval once a chat bot is set up', () => {
  const env = { ...process.env, DATA_DIR: mkdtempSync(join(tmpdir(), 'agentvault-')) }
  const admin = (args: string[], input?: string) => execFileSync(process.execPath, ['src/broker/admin.ts', ...args], { cwd: root, env, input, encoding: 'utf8' }).trim()
  expect(admin(['default-approval'])).toBe('prompt')
  admin(['chat-discord', '--user-id', OWNER_DISCORD_ID], DISCORD_TOKEN)
  expect(admin(['default-approval'])).toBe('chat')
})

it.each([['revoke-grant', 'hermes', 'typo'], ['agent-disable', 'typo']])('admin %s fails loudly when it matched nothing', (...args) => {
  const env = { ...process.env, DATA_DIR: mkdtempSync(join(tmpdir(), 'agentvault-')) }
  expect(() => execFileSync(process.execPath, ['src/broker/admin.ts', ...args], { cwd: root, env, stdio: 'pipe' })).toThrow(/typo/)
})
