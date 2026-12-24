---
name: agentvault-setup
description: Install and configure AgentVault end to end on a Mac, connect it to Hermes (or another MCP agent), enroll the first account and verify the stack. Use when asked to set up, install or connect AgentVault.
---

# Set up AgentVault

You are helping the user install AgentVault on their own Mac. The repo docs are authoritative; this skill sequences them. Read each linked section before acting on it.

## Ground rules

- **Ask before every step that changes the machine**: running `scripts/install.sh`, `scripts/start.sh`/`stop.sh`, `docker compose up`, `launchctl`, codesigning, writing `~/.hermes/config.yaml`, or anything that touches the Keychain. Show the command, wait for a yes. See [AGENTS.md](../../AGENTS.md).
- **Never read, print, type or ask for a real password.** The user types passwords into the native helper dialog. Do not open `~/.agentvault/agent-token`, `secrets/worker_token` or Keychain items; check only that they exist.
- Do not edit allowlists, private-network checks or approval logic to get past an error. Stop and report it.
- Report each step's outcome honestly. If something was skipped or failed, say so.

## 1. Prerequisites

Check, do not install without asking:

| Need | Check |
|---|---|
| macOS (Keychain helper) | `uname` is `Darwin`. On Linux, stop and point to the dev quick start in [README.md](../../README.md#quick-start-linux-dev) (fake credentials only) |
| Node 24+ | `node --version` |
| pnpm | none needed; the installer runs the pinned version through `npx` |
| Docker Desktop running | `docker info`; suggest enabling "Start Docker Desktop when you sign in" |
| Swift 5.9+ | `swift --version`; otherwise `xcode-select --install` |
| Hermes (optional) | `command -v hermes` |

## 2. Install

Read [`scripts/install.sh`](../../scripts/install.sh) and [Operations: Install](../../docs/operations.md#install), then summarise to the user what it will do: install deps, create `secrets/worker_token`, build and codesign the Swift helper from `native/AgentVaultHelper` into `~/.agentvault/bin/AgentVaultHelper.app`, start `docker-compose.yml`, create the `hermes` agent token, pair (a native prompt plus Touch ID), install the LaunchAgent from `scripts/launchd/`, link the `agentvault` CLI and connect Hermes.

Ask whether to sign with a Developer ID (`AGENTVAULT_SIGN_IDENTITY`) so rebuilds keep Keychain access; ad hoc signing is the default. With approval, run `scripts/install.sh` from the repo root. It is safe to re-run. Tell the user to watch for the pairing prompt.

## 3. Connect the agent

- **Hermes:** the installer runs `hermes mcp add` and copies [`hermes/SKILL.md`](../../hermes/SKILL.md) to `~/.hermes/skills/agentvault/`. If `hermes` was missing it printed a config instead; with approval, merge it into `~/.hermes/config.yaml` using [`hermes/config.example.yaml`](../../hermes/config.example.yaml) and [README: Hermes config](../../README.md#hermes-config).
- **Other MCP clients:** register a stdio server with an absolute `node` path, args `<repo>/src/mcp-adapter/main.ts`, and env `AGENTVAULT_BROKER_URL=http://127.0.0.1:7800`, `AGENTVAULT_TOKEN_FILE=~/.agentvault/agent-token` (absolute path). Set the tool timeout to 300s or more. Give the agent `hermes/SKILL.md` as its usage instructions.

## 4. Accounts and approvals

Add `~/.agentvault/bin` to `PATH` for the session. Then ask the questions below one at a time, and repeat 4.2 to 4.4 for each account the user wants to add. Read [Operations: Login approval modes](../../docs/operations.md#login-approval-modes) first.

### 4.1 Approvals from the phone

Do this once, before the first account, and recommend it: without a chat bot, the user must be at the Mac for every login. Skip it only if the user declines or a bot is already set up. Running either command again replaces the active provider. Offer Discord first, or Telegram. Only one is active, whichever was set up last. Walk the user through the matching steps in [Set up Telegram approval](../../docs/operations.md#set-up-telegram-approval) or [Set up Discord approval](../../docs/operations.md#set-up-discord-approval), one step at a time.

- Telegram must use a bot used only by AgentVault, never the one Hermes uses.
- Discord can either post in a channel the user already shares with Hermes, using Hermes' own bot, or DM from a bot used only by AgentVault. Ask which they prefer. The channel needs a channel id, Hermes' bot token (from wherever the user configured Hermes' Discord bot), and View Channel, Send Messages, Add Reactions and Read Message History for that bot in the channel. Hermes can see and edit those prompts, so an edited prompt is denied ([ADR 0009](../../docs/adr/0009-discord-shared-bot-channel.md)).
- The user pastes the bot token into a hidden prompt. **Never ask for the token in chat or pass it as an argument.** Have the user run the command in their own terminal:
  - Telegram: `agentvault chat telegram --chat-id <numeric user id>`
  - Discord in a channel: `agentvault chat discord --user-id <user id> --channel-id <channel id>`
  - Discord by DM: `agentvault chat discord --user-id <user id>`
- The user and channel ids are not secret; you may help them find them.

### 4.2 Which account

Ask which site and account. Only `test-shop` ships; for a real site, follow [Operations: Adding a site adapter](../../docs/operations.md#adding-a-site-adapter) with the user and keep `checkout: null` until the [checkout verification](../../docs/operations.md#verify-a-checkout-adapter-before-enabling-transactions) is done. Recommend a dedicated low-risk account first ([real-site pilot](../../docs/operations.md#phase-6-real-site-pilot)).

```bash
agentvault credential add <account-id> --site <site-id>   # user types the password in the native dialog
```

### 4.3 How to approve logins

Ask how the user wants to approve this account's login requests, and explain the trade-off:

| Choice | Mode | Fits when |
|---|---|---|
| On the Mac, with Touch ID | `prompt` (default without a chat bot) | The user is usually at the Mac. Safest |
| From the phone, in Telegram or Discord | `chat` (default once a chat bot is set up) | The agent runs while the user is away from the Mac |
| No approval | `auto` | Low-risk account the agent may use freely. Every login is still audited as `auto_approved` |

`chat` and `auto` show a one-time native confirmation with Touch ID on the Mac that marks the account unattended, so the user must be at the Mac when the grant is made. Purchases always need the native prompt, whatever the mode. Both work with the screen locked but not while the Mac sleeps, so ask whether this Mac stays awake and say so if it does not.

### 4.4 Grant

Ask whether the agent may request purchases on this account. Only offer it once the site's checkout is verified; a yes adds `--transactions`.

```bash
agentvault grant <account-id> [--approval prompt|chat|auto] [--transactions]
```

Confirm with `agentvault grants` that the mode and transactions flag are what the user chose.

## 5. Verify

| Check | How | Expect |
|---|---|---|
| Containers | `agentvault status` | broker and browser-worker running; agent token present |
| Broker | `curl -fsS http://127.0.0.1:7800/healthz` | `{"ok":true}` |
| Helper | `launchctl print gui/$(id -u)/dev.agentvault.helper \| grep state` and `lsof -nP -iTCP:47800 -sTCP:LISTEN` | running, listening |
| Accounts | `agentvault accounts` | the enrolled account |
| Test login | below | `authenticated` |

Test login against the mock shop, with approval: start it with `docker compose --profile dev up -d mock-shop`, enroll a **fake** account (`agentvault credential add demo --site test-shop`; the user types the fake `TEST_USER` from [`mock-shop/shop.ts`](../../mock-shop/shop.ts) into the dialog), `agentvault grant demo --approval <mode chosen in 4.3>`, then from the agent call `browser_navigate` to `http://mock-shop:4000/login`, `request_login` for `demo` (the user approves on the Mac, taps Approve in Telegram, reacts ✅ in Discord (in the DM, or on the prompt that mentions them in the channel), or nothing for `auto`), and `get_session_status`. For `chat`, a timeout returns `approval_unavailable`; check the bot token, and on Discord that the bot shares a server with the user and may DM them, or in channel mode that Hermes' bot can post and react in that channel. Finish with `revoke_session`. Afterwards offer to remove it: `agentvault credential remove demo` and `docker compose --profile dev stop mock-shop`.

If anything fails, use [Operations: Locked, logged out, rebooted](../../docs/operations.md#locked-logged-out-rebooted) and `docker compose logs broker`, and the audit log (`agentvault audit`).

## 6. Hand off

Tell the user what was installed, which accounts are granted, each one's approval mode and chat provider, whether transactions are allowed, what was not verified, and how to revoke ([Operations: Revoking access](../../docs/operations.md#revoking-access)).
