# Magnus documentation

Start with the [root README](../README.md) for installation and the quick start. Each package's
README is the reference for its installation, configuration and environment variables, and its
`AGENTS.md` holds the rules for editing it.

## Architecture

- [Architecture](APP_ARCHITECTURE.md): the UIs, the server, the agent, Ardent, and how requests
  and credentials flow between them.
- [Hermes Agent management](APP_ARCHITECTURE_HERMES.md): desired state, reconciliation through the
  node agent, managed configuration and the plugin API.
- [Hermes registry](HERMES_REGISTRY.md): revisioned skills, plugins, MCP servers and tool policy,
  staged rollouts and host enrollment.
- [Hosting the Hermes dashboard in HiveXUI](HERMES_DASHBOARD_HIVEXUI.md): how the console isolates
  the embedded Hermes dashboard today, and what HiveXUI needs to host it instead (design note).
- [Codex CLI management](APP_ARCHITECTURE_CODEX.md): version checks, updates and ChatGPT sign-in for
  the Codex CLI on managed hosts.
- [Console API route inventory](console-api.md): browser-facing and machine-only routes, the ingress
  allowlist, Oathweave authentication and the browser contract export.

## Commands and coordination

- [Command receipts and recovery](COMMAND_RECEIPTS.md): durable per-node receipts, uncertain
  outcomes and signed reconciliation.
- [Per-node credentials](NODE_CREDENTIALS.md): each node's own Ed25519 key, the automatic upgrade
  of existing nodes, enrollment tokens, revocation, rollback and the phase plan.
- [Command resource leases](COMMAND_RESOURCE_LEASES.md): durable ownership of node commands, node
  enrollment, and shared repository, provider and GPU leases.
- [Managed scheduler](../packages/agent/MANAGED_SCHEDULER.md): finite managed cron schedules on the
  agent and the cleanup of Hermes schedule sources remembered before 1.1.6.

## Operations

- [Ardent agents](ARDENT.md): New Agent deployment, per-agent HiveMem credentials, live task
  streams and the Oathweave service identity for the Ardent bridge.
- [Context-only Ardent adoption](ARDENT_CONTEXT_ADOPTION.md): pinned engine staging,
  per-profile continuity acceptance, managed activation and runtime rollback.
- [Stopped native profile snapshots](NATIVE_SNAPSHOTS.md): the root-only `magnus-agent
  native-snapshot` capture, verification and staged restore of Ardent profiles.
- [Embermend bridge](embermend.md): the optional, grant-scoped Embermend product bridge and its
  ownership settlement.
- [Security Fusion moves to Cindertrace](CINDERTRACE_MIGRATION.md): migrating a retired local-mode
  installation and the optional response adapter.
- [Upgrading](../UPGRADING.md): every upgrade path, the automation switches and upgrade problem codes.
- [Public-release privacy and security review](PUBLIC_RELEASE_REVIEW.md): fixes, validation and
  publication prerequisites from the pre-release review.
- [Publishing packages](PUBLISHING.md): required review, npm authentication,
  dry runs and version-tag releases.
- [Observability](OBSERVABILITY.md): metrics, suggested objectives and alerts, data retention,
  application probes and Hermes proxy security events.
- [Example application probes](examples/application-probes.json).
- [Script guide](../scripts/README.md): repository checks and local cleanup.

## Package references

| Package | Reference |
| --- | --- |
| `@hivemagnus/magnus-ui` | [apps/dashboard/README.md](../apps/dashboard/README.md) |
| `@hivemagnus/magnus-server` | [services/control-api/README.md](../services/control-api/README.md) |
| `@hivemagnus/magnus-fleet-gateway` | [services/fleet-gateway/README.md](../services/fleet-gateway/README.md) |
| `@hivemagnus/magnus-agent` | [packages/agent/README.md](../packages/agent/README.md) |
| `@hivemagnus/ardent` | [Ardent README](https://github.com/HiveMagnus/Ardent#readme) (separate repository) |
| `@hivemagnus/magnus-contracts` | [packages/contracts/README.md](../packages/contracts/README.md) |
| `@hivemagnus/magnus-skills` | [packages/skills/README.md](../packages/skills/README.md) |
| `@hivemagnus/magnus` | [packages/magnus/README.md](../packages/magnus/README.md) |
| `@hivemagnus/magnus-oathweave` (private) | [packages/oathweave/README.md](../packages/oathweave/README.md) |
| Native Hermes Agent and Codex builders | [tooling/native-hermes](../tooling/native-hermes/README.md), [tooling/native-codex](../tooling/native-codex/README.md) |

## Documentation checks

`npm run docs:check` checks that every package has a README and an `AGENTS.md` and appears in the
package maps of the root README, the root `AGENTS.md` and the architecture guide, that local
Markdown links resolve, that console routes named in the documentation exist in the built Next.js
route manifest, and that the console's environment table matches its runtime configuration. The
route check needs a console build (`npm run dashboard:build`). After changing the console's
environment schema, run `npm run docs:generate`. `npm run docs:links` runs only the checks that
need no build.
