# AgentVault

**Your agent clicked "Place order". AgentVault blocked it.**

AgentVault signs AI agents in to websites without showing them the password, and holds every purchase until you approve that exact order. It runs on your own machine, for [Hermes](#hermes-config) or any other MCP client.

```diff
  browser_click  "Place order"
- blocked        no_valid_approval

  request_transaction_approval
  ABC Classic Pant, Black / 32     128.00
  Shipping                           5.00
  Total                        133.00 GBP
! you            Touch ID on your Mac
+ approved       works once, for 2 minutes

  browser_click  "Place order"
+ submitted      Order confirmed
```

<p align="center">
  <img src="docs/assets/approve-login.png" width="300" alt="macOS prompt: hermes wants to sign in, with the website, account and session length, and Deny and Approve once buttons">
  <img src="docs/assets/approve-purchase.png" width="300" alt="macOS prompt: hermes wants to place an order, with the total, delivery address, payment method and product, and Deny and Approve purchase buttons">
</p>
<p align="center"><sub>The real prompts, from a run against the bundled test shop. Deny is the default button, and approving needs Touch ID or your Mac password.</sub></p>

## Who can see and do what

| | Your agent | AgentVault | You |
|---|---|---|---|
| **Password** | Never | Only during sign-in | Stored in your macOS Keychain |
| **Session cookies** | Never | In memory, until the session ends | Can end a session at any time |
| **Page text** | Yes, with known secrets redacted | Yes | Can audit every action |
| **Signing in** | Has to ask | Types the password itself | Approve on your Mac, in Telegram or Discord, or let it through, per account |
| **Placing an order** | Blocked | Checks it is the order you approved | Approve each one on your Mac |

## What it does not protect against

- **An agent that can run commands as you.** With a terminal and Docker access under your macOS user, it can reach the broker directly. The Mac prompts still stand in its way, except for accounts you set to approve in chat or automatically.
- **Shops nobody has reviewed.** Buying works only on sites with a reviewed checkout adapter. Elsewhere, AgentVault blocks requests that look like a checkout and you finish the order yourself, but that check is a best guess.
- **Bot checks, CAPTCHAs and 2FA.** It does not get past them.

This is an MVP. The whole flow has been run on a real Mac against the bundled test shop, but **no real shopping site has been tested yet**. Start with an account you could afford to lose, and read the [security limitations](docs/security-limitations.md).

## Try it with fake money

Runs the full purchase in Docker against the bundled test shop. No Mac, Keychain or real account needed, just Docker, Node 24 and pnpm.

```bash
git clone https://github.com/wezzcoetzee/hermes-password-manager.git && cd hermes-password-manager
pnpm install
mkdir -p secrets && openssl rand -hex 32 > secrets/worker_token
pnpm test:docker                     # signs in, gets blocked, gets approved, buys
docker compose --profile dev down -v # clean up
```

## Install on your Mac

You need Docker Desktop or OrbStack, Node 24 or newer, and the Xcode Command Line Tools. Or point your agent at [skills/setup/SKILL.md](skills/setup/SKILL.md) and let it walk you through.

```bash
scripts/install.sh      # builds the helper, starts Docker services, pairs them, connects Hermes
export PATH="$HOME/.agentvault/bin:$PATH"

# Once: approve sign-ins from your phone. Paste the bot token when asked.
agentvault chat discord --user-id <your-id> --channel-id <channel-id>

# Once per account
agentvault credential add my-account --site <site>   # you type the password into a Mac window
agentvault grant my-account                          # confirm with Touch ID; add --transactions to let the agent ask to buy
```

`<site>` is the `id` of a file in `sites/`. Only `test-shop` ships, so [add an adapter](docs/operations.md#adding-a-site-adapter) for each real site. Every command is in the [CLI reference](docs/operations.md#cli-reference).

## Approve from your phone

You need to be at the Mac once, for the setup above. After that, each time your agent wants to sign in, a message appears in Discord. React ✅ within 120 seconds and AgentVault signs in. Only your reaction counts, so the agent cannot approve itself.

The bot can be the one Hermes already uses, posting in a channel you share with it. Leave out `--channel-id` to get DMs from a separate bot instead. See [how to find the ids and set up the bot](docs/operations.md#set-up-discord-approval), or [use Telegram](docs/operations.md#set-up-telegram-approval).

### Choose per account

| `agentvault grant my-account` with | Each sign-in | Good for |
|---|---|---|
| `--approval chat` (default once a chat bot is set up) | You approve in Discord or Telegram | Most accounts |
| `--approval auto` | Nobody is asked; it is only logged | Low-risk accounts your agent can use freely |
| `--approval prompt` (default without a chat bot) | You approve on the Mac with Touch ID | Accounts you only want used while you are there |

Accounts you granted before setting up the bot stay as they were. Run `agentvault grant <id>` again to switch one to chat, adding `--transactions` if it should keep purchases. `agentvault grants` shows what each account uses.

### What works while you are away

| The Mac is | Sign-ins with `chat` or `auto` | Purchases |
|---|---|---|
| Awake and unlocked | Yes | Approve on the Mac |
| Awake with the screen locked | Yes | No |
| Asleep, off or logged out | No | No |

Your passwords stay on that Mac, so **install AgentVault on one that stays on**, such as a Mac mini, rather than a laptop you close. After a restart, sign in to the Mac once so everything starts again. Purchases always need you at the Mac.

Discord approval has been tested against a simulated Discord, not the real service yet, so try one sign-in before you rely on it.

## How it works

![How AgentVault signs an agent in](docs/assets/how-it-works.svg)

```mermaid
flowchart LR
  H[Hermes Desktop] -- stdio MCP --> A[MCP adapter<br/>host, node]
  A -- "HTTP + bearer token<br/>127.0.0.1:7800" --> B
  subgraph D[Docker Desktop VM]
    B[credential-broker<br/>SQLite, policy, audit]
    W[browser-worker<br/>Playwright Chromium]
    B <-- "internal network + shared token" --> W
  end
  B -- "signed HTTP<br/>host.docker.internal:47800" --> N[Native Swift helper<br/>host, LaunchAgent]
  N <--> K[(macOS Keychain)]
  N <--> P[Native prompt + Touch ID]
  B -- "chat approvals<br/>(own bot, or Hermes' bot<br/>in a Discord channel)" --> C[Telegram or Discord]
  W -- allowlisted origins only --> S[(Merchant sites)]
```

- The agent only ever talks to the broker through the MCP adapter. The broker never returns credentials or cookies.
- Passwords live in the macOS Keychain, owned by the helper. They leave it only after you approve (or without asking, for an account you set to `auto`), sealed to the broker's key, and go straight into the browser worker's login form.
- Details: [docs/architecture.md](docs/architecture.md), [docs/threat-model.md](docs/threat-model.md).

## MCP tools

Hermes registers these as `mcp_agentvault_<tool>`.

| Tool | Purpose |
|---|---|
| `list_accounts` | Accounts this agent may log in to (masked usernames, never secrets) |
| `browser_navigate` | Open an allowlisted URL; omit `sessionId` to start a session |
| `request_login` | Ask the user to approve a login (native prompt, Telegram or Discord, or pre-approved, per grant); blocks until decided |
| `get_session_status` | `anonymous`, `authenticated`, `expired`, `revoked`, `terminated` |
| `revoke_session` | End a session and discard its cookies |
| `browser_snapshot` | Page text plus numbered element refs (marked untrusted) |
| `browser_click` | Click by ref; order submission blocked without approval |
| `browser_fill` | Type into an input by ref |
| `browser_select` | Choose a `<select>` option by label |
| `browser_scroll` | Scroll up or down |
| `browser_back` | History back |
| `browser_wait` | Wait for load or text |
| `browser_screenshot` | Viewport PNG with inputs masked; only on sites with `screenshots: true` |
| `request_transaction_approval` | Read the order summary from checkout and ask the user to approve; single use, 2 min |
| `get_transaction_status` | Status of an approval |

## Hermes config

In `~/.hermes/config.yaml` (also in `hermes/config.example.yaml`):

```yaml
mcp_servers:
  agentvault:
    command: /usr/local/bin/node   # absolute path; Hermes filters PATH for stdio servers
    args: ["/Users/<you>/agentvault/src/mcp-adapter/main.ts"]
    env:
      AGENTVAULT_BROKER_URL: "http://127.0.0.1:7800"
      AGENTVAULT_TOKEN_FILE: "/Users/<you>/.agentvault/agent-token"
    timeout: 320          # a chat approval plus a native prompt can take up to 295s
    connect_timeout: 30
```

Keep `timeout` at 300 or more: the adapter allows 295s for `request_login` and `request_transaction_approval` (`APPROVAL_TOOL_TIMEOUT_MS` in `src/shared/tools.ts`).

## Quick start (Linux dev)

No Keychain, no native prompts. The dev helper stores credentials in plaintext JSON and asks for approval on a TTY. Fake credentials only.

```bash
pnpm install
npx playwright install chromium
pnpm test                                     # unit + e2e
mkdir -p secrets && openssl rand -hex 32 > secrets/worker_token   # skip if the file exists
docker compose --profile dev up -d            # broker, worker, mock shop
pnpm test:docker                              # full stack smoke test via the real MCP adapter
docker compose --profile dev up -d            # the smoke test repoints the broker's helper URL; restore it

# Run the dev helper by hand
export AGENTVAULT_DEV_HELPER=1 AGENTVAULT_HELPER="node src/dev-helper/main.ts"
node src/cli/main.ts agent add hermes
node src/cli/main.ts pair
node src/cli/main.ts credential add demo --site test-shop
node src/cli/main.ts grant demo --transactions
HELPER_BIND=172.17.0.1 node src/dev-helper/main.ts serve   # docker bridge gateway; approvals are typed here
```

The dev helper listens on `127.0.0.1` by default, which containers on Linux cannot reach. Bind it to the Docker bridge gateway (`docker network inspect bridge`), not `0.0.0.0`. On hosts with `ufw`, container-to-host traffic may still be blocked. `pnpm test:docker` avoids this by running the helper in a container.

## Testing

| Command | What it covers |
|---|---|
| `pnpm test` | All of vitest: unit (crypto, guard, sanitize, helper protocol) and e2e |
| `pnpm test:e2e` | `test/e2e`: acceptance purchase flow and security tests against real Chromium, the mock shop and the dev helper |
| `pnpm test:docker` | Starts the compose stack, drives it through the stdio MCP adapter with a dev helper in a container |
| `scripts/verify-crypto-interop.sh` | Compiles the Swift helper's `Crypto.swift` with swift-crypto and checks sign/verify and seal/open against the Node broker, both directions |
| `pnpm typecheck`, `pnpm lint` | `tsc --noEmit`, eslint |

Only the interop script touches Swift code; the AppKit, Keychain and LocalAuthentication parts need a Mac.

## Layout

```
src/broker/         policy core, agent API (:7800), worker-facing API (:7801), SQLite, admin commands
src/browser-worker/ Playwright sessions, network guard, snapshot, scrubbing
src/mcp-adapter/    stdio MCP server for Hermes
src/dev-helper/     Node stand-in for the native helper (Linux dev and CI only)
src/cli/            host-side `agentvault` CLI
src/shared/         tool schemas, site schema, helper/worker protocols, crypto
native/AgentVaultHelper/  Swift helper (SwiftPM): pair | enroll | delete | unattended | serve
sites/              reviewed site adapters (JSON)
migrations/         SQLite schema
mock-shop/          local shop used by tests
docker/ docker-compose.yml   broker and worker images, stack definition
scripts/            install.sh, start.sh, stop.sh, launchd/dev.agentvault.helper.plist
hermes/             config.example.yaml, SKILL.md (installed to ~/.hermes/skills/agentvault)
test/               unit, e2e (real Chromium), docker smoke
skills/setup/       agent-guided install skill
docs/               architecture, ADRs, research, threat model, limitations, operations
```

## Docs

- [Agent guidance](AGENTS.md) and [documentation map](docs/index.md)
- [Architecture](docs/architecture.md)
- [Threat model](docs/threat-model.md)
- [Security limitations](docs/security-limitations.md)
- [Operations](docs/operations.md)
- [Research (Hermes, Apple Passwords, macOS options)](docs/research.md)
- ADRs: [0001](docs/adr/0001-hybrid-native-plus-docker.md), [0002](docs/adr/0002-apple-passwords-not-integrated.md), [0003](docs/adr/0003-network-level-transaction-boundary.md), [0004](docs/adr/0004-site-adapters-as-reviewed-config.md), [0005](docs/adr/0005-sqlite-node-builtin-and-no-build-step.md), [0006](docs/adr/0006-signed-helper-protocol.md), [0007](docs/adr/0007-configurable-login-approval.md), [0008](docs/adr/0008-discord-chat-approval.md), [0009](docs/adr/0009-discord-shared-bot-channel.md), [0010](docs/adr/0010-chat-approval-by-default.md)
