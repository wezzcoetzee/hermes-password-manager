# 0010: Chat approval by default once a bot is set up

Status: Accepted. Amends [ADR 0007](0007-configurable-login-approval.md), which made `prompt` the default for every grant.

## Context
AgentVault is meant to be set up once and then used by an agent while the operator is elsewhere. With `prompt` as the default, an operator who had connected Discord still had to be at the Mac for every login unless they remembered `--approval chat` on each grant.

## Decision
- `agentvault grant <id>` without `--approval` uses `chat` if a Telegram or Discord bot is configured, otherwise `prompt`. The CLI asks the broker through the `default-approval` admin command.
- Existing grants keep their mode until `agentvault grant` is run again.
- A `chat` grant still needs the native confirmation and Touch ID that set the helper's `unattended` flag, so configuring a bot alone never lets a password out without a prompt on the Mac.
- `auto` is never a default. Purchases still need the native prompt.

## Why not
- Switching existing grants when a bot is added: the helper needs a Touch ID confirmation per account, so the broker cannot do it alone.
- `auto` as the default: a prompt-injected agent could sign in to any granted account with no human involved.

## Consequences
- Re-running `agentvault grant <id>` on a `prompt` or `auto` grant changes it to `chat` once a bot is set up. Pass `--approval` to keep another mode.
- The CLI and broker image must match: after pulling this change, rebuild the broker with `scripts/install.sh` before running `agentvault grant` without `--approval`.
- Unattended release works while the screen is locked. This was checked on macOS 27 by sending signed logins to an isolated build of the helper with a fake account: the marked account was released, and an unmarked account and a request without `unattended` both returned `unavailable`. The login keychain does not apply `WhenUnlockedThisDeviceOnly`. It would fail if the login keychain itself locks, which macOS does not do by default.
