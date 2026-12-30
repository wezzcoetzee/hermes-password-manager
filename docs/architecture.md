# Architecture

AgentVault lets an AI agent (Hermes) browse and sign in to websites without ever seeing the password, and asks a person before money moves. The agent's tool calls reach a policy broker in Docker, which drives a separate browser container and asks a native macOS helper for approval and credentials. The dev helper stands in for the Mac on Linux, with fake accounts only.

## Topology

```mermaid
flowchart TB
  subgraph U["Untrusted"]
    M["Hermes model + page content"]
    WEB["Merchant websites"]
  end
  subgraph HOST["macOS user session"]
    OP["Operator"]
    CLI["agentvault CLI"]
    AD["MCP adapter"]
    HP["Native helper"]
    KC[("Keychain")]
  end
  subgraph VM["Docker Desktop VM"]
    BR["Broker"]
    DB[("broker-data: SQLite, keys")]
    WK["Worker + Chromium"]
  end
  CHAT["Telegram or Discord"]
  M -- "tool calls only" --> AD
  AD -- "T1 bearer token" --> BR
  BR -- "T2 worker token, internal net" --> WK
  WK -- "consume approval" --> BR
  BR -- "T3 signed + pinned keys" --> HP
  HP -- "reads credential" --> KC
  WK -- "T4 allowlist guard" --> WEB
  BR -- "T5 bot token, chat grants only" --> CHAT
  BR -- "state and audit" --> DB
  OP -- "admin commands" --> CLI
  CLI -- "docker compose exec" --> BR
  CLI -- "pair, enroll, unattended" --> HP
```

| Component | Runs | Responsibility | Holds |
|---|---|---|---|
| MCP adapter (`src/mcp-adapter`) | Host, spawned by Hermes over stdio | Validates tool input (zod), forwards to broker with the agent bearer token, 295s timeout for approval tools (`APPROVAL_TOOL_TIMEOUT_MS`), 60s otherwise | Agent token (read from `AGENTVAULT_TOKEN_FILE`) |
| credential-broker (`src/broker`) | Docker, published `127.0.0.1:7800` | AuthN of agents, grants, session state, approvals, audit, all policy decisions. Internal API on `:7801` for the worker. Optional Telegram long poll or Discord reaction polling for chat login approvals | SQLite DB, broker keypairs (volume `broker-data`), worker token (docker secret), chat bot token (`settings`) |
| browser-worker (`src/browser-worker`) | Docker, no published port | Playwright Chromium contexts, one per session; network guard; types the password; reads order summary; scrubs output | Session cookies and the password transiently, in memory |
| Native helper (`native/AgentVaultHelper`) | Host, LaunchAgent in the GUI session | Keychain storage, native prompts, Touch ID, signs responses, seals credentials | Passwords (Keychain), helper keypair, pinned broker keys |
| Operator CLI (`src/cli`) | Host, run by the operator | `agentvault` commands: runs `src/broker/admin.ts` inside the broker container through `docker compose exec`, and calls the helper to pair, enroll and set `unattended`. Admin has no network API | Never handles passwords; writes agent token files under `~/.agentvault` |
| Dev helper (`src/dev-helper`) | Linux dev/CI | Same protocol as the Swift helper, plaintext store, TTY prompt | Plaintext credentials (fake only) |
| Site adapters (`sites/*.json`) | Loaded by broker, sent to worker on session open | Per-site origins, login selectors, checkout boundary | Nothing secret |

The adapter is deliberately thin. The broker is the only policy decision point; the worker enforces the network boundary it is told about but cannot mint approvals.

## Trust boundaries

The T1 to T5 labels are the edges in the topology diagram.

| Boundary | Control |
|---|---|
| T1 agent to broker | Bearer token (stored as sha256), zod validation, per-agent grants, session ownership checks |
| T2 broker to worker | Shared token (`x-av-worker-token`, constant-time compare), `core` network is `internal: true` |
| T3 broker to helper | ECDSA-signed requests and responses, pinned keys both ways, sealed credentials, human approval |
| T4 worker to internet | Per-session origin allowlist, private-address block, redirect vetting, transaction boundary |
| T5 broker to chat provider | Outbound only. Telegram: AgentVault's own bot, long poll; a tap counts only from the configured user's private chat, for a pending request id. Discord: polls reactions on a per-request DM or channel message; only the configured user's ✅ or ❌ counts, and ✅ on an edited message denies. In channel mode the token may be Hermes' bot. Both expire after 120s ([ADR 0007](adr/0007-configurable-login-approval.md), [ADR 0008](adr/0008-discord-chat-approval.md), [ADR 0009](adr/0009-discord-shared-bot-channel.md)) |

## Data stored

SQLite at `/data/agentvault.db` (WAL), schema in `migrations/` (applied in order by `src/broker/db.ts`).

| Table | Contents |
|---|---|
| `agents` | name, `token_hash` (sha256), disabled |
| `accounts` | id (also the Keychain account key), site id, username (plaintext), label, max session minutes |
| `grants` | agent x account, `allow_transactions`, `approval` (`prompt`, `chat` or `auto`) |
| `sessions` | id, agent, site, account, state, created/expires |
| `transaction_approvals` | session, `summary_hash`, merchant, total, currency, status, expiry |
| `audit_events` | ts, event, outcome, ids, JSON detail |
| `settings` | pinned helper public key; chat provider, and the Telegram or Discord bot token, owner id and optional Discord channel when chat approval is set up |

Also in `broker-data`: `keys/identity.json` (broker signing and sealing private keys, mode 0600).

**Never stored by the broker:** passwords, session cookies, addresses, payment details, full order summaries (only merchant, total, currency and a hash), the agent token itself. The audit table is written without secrets (`test: records security events without secrets`). Passwords exist in the Keychain, in broker and worker memory during a login, and nowhere else. Worker sessions are in memory only.

## Login flow

```mermaid
sequenceDiagram
  participant H as Hermes
  participant A as MCP adapter
  participant B as Broker
  participant W as Worker
  participant N as Native helper
  participant U as User
  H->>A: browser_navigate(url)
  A->>B: POST /v1/tools/browser_navigate
  B->>B: grant exists for an account on this origin?
  B->>W: open session (anonymous, 30 min)
  H->>A: request_login(sessionId, accountId)
  A->>B: request_login
  B->>B: check grant, same site, session anonymous
  B->>N: signed POST /v1/login (requestId, agent, site, username)
  N->>U: native prompt + Touch ID
  U-->>N: approve
  N->>N: read Keychain, seal to broker sealing key
  N-->>B: signed response bound to nonce, sealed credential
  B->>B: verify signature and requestId, then unseal
  B->>W: login(username, password)
  W->>W: goto login.url, check origin, fill, submit, wait for successPath
  W-->>B: ok
  B->>B: session authenticated, expiry = min(requested, account max)
  B-->>H: authenticated, expiresAt
```

Denied or `unavailable` (no GUI, locked, timeout) answers return `denied` or `approval_unavailable`, and the session stays anonymous. A bad signature or mismatched request id raises an error and counts as denied. The helper's Touch ID step shares the prompt's 120s deadline, with 8s of grace after a late click, so one prompt never stays open past the broker's 130s wait. The helper answers one request at a time; one queued behind another for more than 30s is rejected as stale rather than prompted.

### Login approval modes

The sequence above is a `prompt` grant. A grant can instead be `chat`, the default once a chat bot is set up, or `auto` ([ADR 0007](adr/0007-configurable-login-approval.md), [ADR 0010](adr/0010-chat-approval-by-default.md)). The broker then decides consent itself and asks the helper with `unattended: true`. The helper skips its prompt only if the account also has its own `unattended` flag; otherwise it prompts as above.

```mermaid
sequenceDiagram
  participant B as Broker
  participant T as Telegram (AgentVault bot)
  participant U as User
  participant N as Native helper
  B->>T: sendMessage(agent, site, account id, request id) with Approve / Deny
  loop until a decision or 120s
    B->>T: getUpdates (long poll)
  end
  U->>T: tap Approve once
  T-->>B: callback_query from the owner's private chat, request id
  B->>N: signed POST /v1/login, unattended: true
  N->>N: account marked unattended? release without prompt
  N-->>B: signed response, sealed credential
```

With Discord as the chat provider ([ADR 0008](adr/0008-discord-chat-approval.md)), the broker DMs the same text, or posts it in the configured channel with a mention ([ADR 0009](adr/0009-discord-shared-bot-channel.md)), adds ✅ and ❌, and polls who reacted every 2s instead of long polling. Only the configured user's reaction counts, ❌ wins over ✅, and ✅ on a message that was edited denies, because a channel bot may be Hermes' own.

`auto` grants skip the chat step and audit `login_approval` `auto_approved`. Each login writes a `login_approval` row with `channel` `chat` or `auto` for the broker's decision, then one with `channel` `helper` for the helper's answer. Telegram taps from anyone else, for unknown request ids or after a decision are answered "no longer pending" and ignored. Transaction approval never uses these modes.

## Purchase flow

```mermaid
sequenceDiagram
  participant H as Hermes
  participant B as Broker
  participant W as Worker
  participant N as Helper
  participant U as User
  H->>B: browser_click(place order)
  B->>W: click
  W->>W: route sees submitPath request
  W->>B: consume(sessionId, hash of summary read before click)
  B-->>W: denied: no_valid_approval
  W-->>H: request aborted, transaction blocked
  H->>B: request_transaction_approval
  B->>B: authenticated + allow_transactions + checkout adapter
  B->>W: order_summary (read from DOM)
  W-->>B: summary + summaryHash
  B->>N: signed POST /v1/transaction (items, total, address, payment)
  N->>U: native prompt + Touch ID
  U-->>N: approve
  N-->>B: signed decision
  B->>B: approval approved, 2 min TTL from decision
  H->>B: browser_click(place order)
  B->>W: click
  W->>W: summary re-read just before click
  W->>B: consume(sessionId, hash)
  B->>B: approved, unexpired, hash equal, atomically mark consumed
  B-->>W: allowed
  W->>W: forward request to merchant
```

The first click shows the blocked-before-approval case. The block is at the network layer inside the worker, so it does not depend on the agent clicking the right button ([ADR 0003](adr/0003-network-level-transaction-boundary.md)). Only a top-level navigation during an agent action can spend an approval, so a checkout that submits with `fetch` or XHR is always blocked. Consume denial reasons: `session_not_authenticated`, `no_valid_approval`, `approval_expired`, `order_changed_since_approval`, `approval_already_used`, `order_summary_unreadable`, `broker_unreachable`.

On every site, the worker also blocks non-GET/HEAD requests to other checkout-like paths, and treats `submitPath` on an extra origin as never approvable. Sites without a `checkout` adapter return `manual_checkout_required` from `request_transaction_approval`.

## Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> anonymous: browser_navigate (30 min)
  anonymous --> authenticated: approved login (expiry reset)
  anonymous --> expired: timeout
  authenticated --> expired: timeout
  anonymous --> revoked: revoke_session, agent disabled, failed sign-in or failed first navigation
  authenticated --> revoked: revoke_session, grant revoked, account removed or agent disabled
  anonymous --> terminated: broker boot
  authenticated --> terminated: broker boot
  expired --> [*]
  revoked --> [*]
  terminated --> [*]
```

Expiry is enforced three ways: on each access (`liveSession`), by a 15s sweeper in the broker, and by a timer in the worker. The same access check and sweeper revoke sessions whose agent was disabled, and signed-in sessions whose grant or account was removed; admin commands change only grants, accounts and agents. Ending a session also expires its pending and approved transaction approvals, and so does boot. A new `request_transaction_approval` expires the session's earlier approvals, so only the latest decision counts. Closing a session destroys its Chromium context (cookies included). Only one approval, login or purchase, can be pending per session (`approval_pending`), so an agent cannot flood the user with prompts. The broker calls `close-all` on the worker at startup, retrying every 3s up to 20 times.

## Broker to helper protocol

Transport: HTTP POST to `host.docker.internal:47800`, paths `/v1/login` and `/v1/transaction`. Shared definitions: `src/shared/helper-protocol.ts`, `src/shared/crypto.ts` (mirrored by `native/AgentVaultHelper/Sources/AgentVaultHelper/Crypto.swift`; change both together).

**Request.** Body is `LoginRequest` or `TransactionRequest` from `src/shared/helper-protocol.ts`; `LoginRequest.unattended` asks the helper to release without its prompt, which it honours only for accounts it has marked unattended. Headers `x-av-ts`, `x-av-nonce`, `x-av-signature`. Signature is ECDSA P-256 / SHA-256 (raw `r||s`, base64) by the broker signing key over:

```
POST\n<path>\n<ts>\n<nonce>\n<sha256 hex of body>
```

The helper verifies against the pinned broker key and rejects timestamps more than 30s from its clock (`MAX_CLOCK_SKEW_MS`) and reused nonces. It also refuses a login unless the account id, username and origin match what it enrolled, so the broker cannot ask for a credential to be released for a different site. This is what `src/dev-helper/helper.ts` implements; the Swift helper matches it, checked by hand on macOS including replay rejection.

**Response.** `{ payload, signature }` where `payload` is a JSON string and the helper signs `<nonce>\n<sha256 hex of payload>`. The broker verifies with the pinned helper key, then checks that `payload.requestId` equals the id it sent. Failures map to `helper_signature_invalid` or `helper_binding_invalid` (502), unreachable to `helper_unavailable` (503), no pinned key to `helper_unpaired` (503). None is ever treated as approval.

**Credential sealing.** On approval the helper returns `sealed: { epk, box }`:

1. Generate an ephemeral P-256 key; ECDH with the broker sealing public key.
2. HKDF-SHA256, salt = `requestId`, info = `agentvault/credential/v1`, 32 bytes.
3. AES-256-GCM with a random 12-byte nonce. `box` = nonce || ciphertext || tag (CryptoKit combined layout); `epk` = X9.63 uncompressed point.

Binding the key to `requestId` means a sealed credential cannot be replayed under another request. Plaintext is `{ username, password }`.

**Pairing** (`agentvault pair`): the CLI fetches both broker public keys (`admin pubkeys`), pipes them to `helper pair`, which stores them and prints the helper public key; the CLI pipes that to `admin pair-helper`, which stores it in `settings`. Broker private keys exist only in the `broker-data` volume, never on the macOS filesystem. Re-pairing is a deliberate admin act.

Approval timeout: 120s (`APPROVAL_TIMEOUT_MS`); the broker's HTTP timeout is 130s (`HELPER_TIMEOUT_MS`). The adapter's 295s budget for approval tools is the sum of a chat approval, a helper call and a worker call, so a `chat` grant on an account without the unattended flag normally fits. If the adapter still times out, the broker finishes the request and the agent is told to check its status. MCP clients must allow at least the adapter's budget; the installer and `hermes/config.example.yaml` set Hermes to 320s.

## Broker to worker

Plain HTTP on the `core` network (`internal: true`). Every call carries `x-av-worker-token`, a secret read from the docker secret `worker_token` (`./secrets/worker_token`) in both containers. The worker exposes `/sessions/{open,login,extend,action,close,close-all}`; the broker exposes only `/internal/transactions/consume` to it. Max 8 concurrent sessions. The worker is on `egress` for outbound web; the broker is on `host-link` for the helper, the published port and, when chat approval is configured, `api.telegram.org` or `discord.com`. Containers run read-only, `cap_drop: ALL`, `no-new-privileges`, with CPU and memory limits.

## Browser session controls

- Every request, including sub-resources, goes through `context.route`; the guard checks scheme, origin allowlist (`origin` + `extraOrigins`), private-address resolution (unless `allowPrivateNetwork`), then the transaction rule.
- Playwright routes only the first request of a redirect chain. The worker fetches it with `maxRedirects: 0` and vets the first `Location`; a CDP `Fetch` listener on the page then vets every later hop, with the method the browser will use. A hop whose check cannot complete stays paused.
- WebSockets go through `routeWebSocket` with the same guard. Service workers, downloads, popups (single tab, reported to the agent as `popup_blocked`) and dialogs are blocked or dismissed.
- An action waits for policy decisions and main-frame navigations, and at most 2s for sub-resources it triggered, so a long poll cannot stall later tool calls.
- Snapshots: input values never returned, text capped at 8000 chars, password and cookie values and card-number patterns scrubbed, instruction-like text flagged (advisory), output labelled untrusted.
- Screenshots work only for sites that set `screenshots`, with form fields masked.
- Login refuses to type unless the page is on the site's own origin. Playwright errors quote typed values, so sign-in errors are reduced to the name of the failed step before logging.
- A sign-in that fails or times out returns `login_failed` and closes the session, because the site may have accepted the password anyway.
- If Chromium exits, the worker process exits too and Docker restarts it.

## Key decisions

| Chosen | Rejected | Why |
|---|---|---|
| Native helper on the host, broker and browser in containers ([ADR 0001](adr/0001-hybrid-native-plus-docker.md)) | All native; all Docker; Playwright on the host | Containers cannot reach the Keychain or Touch ID, and page content must not run next to the secrets |
| macOS Keychain as the credential store ([ADR 0002](adr/0002-apple-passwords-not-integrated.md)) | Apple Passwords, AutoFill, unofficial extension channels, Safari sessions | No supported way for a third-party process to read them |
| Purchase boundary on network requests ([ADR 0003](adr/0003-network-level-transaction-boundary.md)) | Blocking buttons in the DOM; trusting the agent to ask first; blocking all non-GET | The first two can be bypassed, the third breaks logins and carts |
| Sites as reviewed JSON in the image ([ADR 0004](adr/0004-site-adapters-as-reviewed-config.md)) | Agent-supplied URLs and selectors; learned selectors; per-site plugins | A prompt-injected agent must not be able to point a login elsewhere |
| `node:sqlite`, TypeScript run without a build ([ADR 0005](adr/0005-sqlite-node-builtin-and-no-build-step.md)) | better-sqlite3 or an ORM; Postgres; emitted bundles | Smaller supply chain and nothing extra to run or keep in sync |
| Signed messages and sealed credentials ([ADR 0006](adr/0006-signed-helper-protocol.md)) | Bearer token; mTLS; Unix socket; plaintext over loopback | Resists replay and impersonation, and binds each answer to its request |
| Chat consent plus a per-account `unattended` flag on the helper ([ADR 0007](adr/0007-configurable-login-approval.md)) | Consent checked by the broker alone; replies through Hermes' gateway; webhooks | A compromised broker or the agent must not be able to approve on its own |
| Discord reactions, optionally on Hermes' bot in a channel ([ADR 0008](adr/0008-discord-chat-approval.md), [ADR 0009](adr/0009-discord-shared-bot-channel.md)) | Buttons over the Gateway | No inbound endpoint or WebSocket to run; the edit check covers a shared token |
| `chat` as the default grant once a bot is set up ([ADR 0010](adr/0010-chat-approval-by-default.md)) | `auto` as default; switching existing grants | The operator is usually away from the Mac, and sign-in should still need a person |
