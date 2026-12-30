# Documentation map

Use this map to find task context without loading every document. Existing architecture, operations and ADR files remain authoritative.

## Orientation

| Need | Document |
|---|---|
| Agent rules and check selection | [AGENTS.md](../AGENTS.md) |
| Components, data, protocols and lifecycle diagrams | [Architecture](architecture.md) |
| Installation, CLI, audit and adapter procedures | [Operations](operations.md) |
| Agent-guided setup | [Setup skill](../skills/setup/SKILL.md) |
| Threats and residual risks | [Threat model](threat-model.md), [limitations](security-limitations.md) |
| Platform research and caveats | [Research](research.md) |

## Scope

There is no browser-based product frontend, so separate frontend and visual design-system documents are not scaffolded. The native prompt behavior is covered by the security docs. No approved future roadmap or active implementation plan is recorded here; do not infer commitments from validation gaps.

The SQL schema lives in `migrations/` (`001_init.sql`, then numbered changes); `src/broker/db.ts` adds migration bookkeeping. No live database was inspected to produce these docs. Library reference dumps are omitted: package versions and APIs should be checked against the relevant source and lockfile when needed.
