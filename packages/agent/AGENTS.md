# AGENTS.md - magnus-agent

Read the repository root `AGENTS.md` first. Its privacy rules apply here too.

## What this is

`packages/agent` (`@hivemagnus/magnus-agent`, bin `magnus-agent`) is the
node-local management daemon. It enrolls a host with the Control API, sends
heartbeats, and serves authenticated management routes on port 4100. It is not
an LLM runtime. Hermes Agent, the Codex CLI and Ardent are separate programs
that the agent can inspect and manage when they are configured.

## Stack

| Area | Choice |
| --- | --- |
| Framework | Hono v4 on `@hono/node-server` |
| Runtime | Node.js `^24.22.3 \|\| ^26.13.1`, ESM |
| Language | TypeScript strict, NodeNext imports with `.js` extensions |
| Auth | Per-node Ed25519 request signatures (`src/security/node-request-auth.ts`), enforced by default; the `x-node-token` shared secret only under an explicit, deprecated `NODE_AUTH_MODE=compat` or `warn`; node-signed command results |
| TLS | Verified outbound TLS through `verifiedFetch()` / `controlApiFetch()`; optional `CONTROL_API_CA_PATH` |

## Commands

```bash
npm run dev
npm run build
npm run typecheck
npm test
```

The package has no database. The Control API stores fleet state.

## Project map

```text
src/
  index.ts              CLI entry: start (default), check, acceptance, env-schema, install-service,
                        enroll, identity, historical-settlements, native-snapshot, reviewed-extensions,
                        --env-file
  cli-args.ts           side-effect-free argument parsing
  start.ts              listener, background loops, shutdown
  env.ts                environment validation (configurationErrors)
  env-catalog.ts        machine-readable env schema
  privileged.ts         MAGNUS_AGENT_PRIVILEGED gating for root-only features
  server.ts             Hono app and route registration
  agent.ts              heartbeat loop
  credential-renewal.ts optional HiveMem token / Tailscale cert renewal
  hermes-sync.ts        optional Hermes registry reconciliation job
  collectors/           health, logs, drift, Docker, GPU, OTel, Tailscale
  executors/            commands, cron, files, skills, Hermes, Codex, Ardent, Embermend, managed
                        terminal, HiveSkills sync, mutation barrier and historical settlements
  native-snapshot/      root-only stopped-profile snapshot CLI (docs/NATIVE_SNAPSHOTS.md)
  security/             request and evidence wire contracts, node identity, completion registries
  upgrade/              managed self-upgrade (shares state with the launcher)
  updater/              retired self-update routes (410)
launcher/               upgrade launcher installed by `install-service`
deploy/                 example systemd units
MANAGED_SCHEDULER.md    finite managed schedules and the Hermes schedule-source cleanup
```

## Rules

- **Configuration comes from the environment.** Never hard-code hosts, users,
  home directories, service units or credential paths. Allowlists, such as the
  `MAGNUS_AGENT_RENEWAL_*` variables, are empty by default.
- **Optional executors stay optional.** Hermes, Codex, Ardent and HiveMem code
  paths must report "not installed / not configured" cleanly when their tools
  or settings are absent, and must never block startup.
- **Privileged mode.** Anything that needs root (system cron, accounts, package
  installs, systemd units, chown of other users' files, sudo) must be gated
  with `src/privileged.ts`: mount `requirePrivileged(feature)` on its routes,
  list it in `PRIVILEGED_FEATURES`, and skip its background work when
  `agentPrivileged()` is false. Never escalate through `sudo`. Add a gating test.
- **File work in another account's home.** A root agent never reads, writes, renames, removes or
  changes ownership by path inside a directory another account controls (a Hermes or Ardent home, a
  profile, a user's credential file): that account can swap any component for a link. Use `ownerFs()`
  (`src/utils/owner-fs.ts`). It runs a fixed list of file operations as the controlling account in a
  short-lived child (its uid and gid, no supplementary groups, a fixed environment), and in the
  agent's own process when the agent is not root or root alone controls the tree. Never put agent
  settings or credentials in a request, never `chown` by path afterwards, and add new operations to
  that list instead of working around it. For a file that must stay root's inside such a directory,
  use `src/utils/safe-open.ts` (no component is followed as a link). `npm run test:owner-file-work`
  proves both as root in a container.
- **The install directory is root's alone.** For a privileged agent every entry under
  `AGENT_INSTALL_DIR` must be root's and not writable by group or others, and every directory above
  it root's (`src/install-trust.ts`). The agent takes a tree another account holds for root at start
  and never changes anything outside it. Never make a file there another account's, never have
  another account read from it (hand bytes over through `ownerFs()` instead, as the staged Ardent
  archive is), and keep the walk free of path lookups another account can redirect.
  `npm run test:agent-install-ownership` proves it as root in a container.
- Owner accounts come only from explicit settings such as `HERMES_USER`,
  `CODEX_USER` and `ARDENT_OWNER_USER`. Do not add generic fallbacks.
- When you add an environment variable, add it to `src/env-catalog.ts` and
  `.env.example`.
- File routes must keep denying agent state, secrets and the TLS key. Child
  processes never inherit agent credentials (`utils/child-env.ts`).
- `src/security/native-completion-registry.ts` must stay byte-identical with
  the server's copy. The server pins its SHA-256 in a test.
- `src/security/node-request-auth.ts` is the request-signature wire contract and must stay
  byte-identical with the server's copy; both packages run the same vectors
  (`services/control-api/src/security/node-request-auth.vectors.json`). The launcher never imports it.
- `src/security/node-evidence.ts` (canonical evidence payloads and the Ed25519 evidence envelope) must
  stay byte-identical with the server's copy; both run `node-evidence.vectors.json`. Evidence leaving the
  agent gets `nodeSignature` through `src/security/evidence-signing.ts` (`nodeEvidenceFields`,
  `withResultEvidence`) at the point it is sent, never in what the ledger stores; decisions from the server
  are checked with `verifyServerDecision`.
- The agent's own records and the legacy `signature` MAC of its evidence use `src/security/local-evidence-keys.ts`
  (`resultSigningKey()` to sign, `resultVerificationKeys()` to verify; the reconciliation pair for historical
  decisions), never `RESULT_SIGNING_SECRET` or `COMMAND_RECONCILIATION_SECRET` directly: from 3.0.0 an agent may have
  neither, and records written with the shared keys must stay readable.
- `NODE_AUTH_MODE` defaults to `enforce` (3.0.0): with a bound key the agent neither accepts nor sends `x-node-token`.
- The agent's own API: an in-process dispatch builds its `Request` with `markLocalDispatch()` (no
  credential); never send `x-node-token` to the agent's own routes.
- Every request to the Control API that carries the node credential goes through `nodeApiFetch()` or
  `controlApiAuthHeaders()` in `src/node-auth.ts`. Never set `x-node-token` by hand in a new sender.
- The node key (`identity/node.key`, `src/security/node-identity.ts`) is never logged, returned,
  sent or placed in an environment variable. File and drift routes must keep refusing the
  `identity` directory. An agent must not bind a key while its self-upgrade is on trial.
- `launcher/launcher.mjs` is copied onto nodes by `install-service`. A
  confirmed self-upgrade replaces it only when the new copy declares a higher
  `LAUNCHER_PROTOCOL` and answers `--protocol`. Keep it dependency-free and
  backwards compatible with older agent versions, keep `--protocol` side-effect
  free, and never let a failed write stop it from starting an agent. Bump
  `LAUNCHER_PROTOCOL` when the launcher changes. When an agent needs a newer
  launcher, also raise `MIN_LAUNCHER_PROTOCOL`, `magnusAgent.minLauncher` in
  `package.json` and `minLauncher` in the release manifest.
- The agent (`src/upgrade/self-upgrade.ts`) and the launcher share the state
  file, its lock (`upgrade-state.lock`), `last-good` and `trial-alive.json`.
  Change both sides together.
- Self-upgrades write only inside the install directory and verify the exact
  integrity the server sent. Never add a path that installs an unpinned
  version or escalates privileges.
- Signed proof domains and route paths are wire contracts with the server.
  Change both sides together.
- A refusal says `executed: false` only when the ledger proved the handler did not
  start and the command id has no receipt (`executors/command-refusal.ts`). What may
  have started stays uncertain. Never weaken this: the server settles leases on it.
- A bare `catch {` that replies with an HTTP error fails `npm run check:reasons` in the
  upgrade, ledger, managed-http, enrollment and scheduler paths: log the cause at WARN,
  or add `// no-reason-needed: why`.
- Do not reintroduce the retired IAM collector, PAM gate, sudo event shipper
  or `/api/iam/*` routes. Host-access IAM belongs to Hive.
- Do not add a second LLM runtime inside the agent.
- Tests use fake data only: `example.com` hosts, `192.0.2.0/24` addresses and
  `/home/operator` paths.

- Reviewed Ardent extensions are the compiled pins (`src/executors/ardent-extensions.ts`) plus a
  signed list in `<install dir>/reviewed-extensions/` (`src/executors/reviewed-extensions.ts`, verified
  with the publisher keys pinned there on every read). A list may only add releases. Never relax its
  signature, schema, name allowlist, owner, mode or symlink checks, and never let it change or remove a
  compiled pin.

- Reviewed historical mutation records come only from the root-controlled
  file `MAGNUS_AGENT_REVIEWED_HISTORICAL_RECORDS`
  (`src/executors/reviewed-historical-records.ts`). Never hard-code records
  or host names in source, and never relax its owner, mode, symlink, size or
  schema checks.

## Writer proofs

The authenticated GET `/api/v1/commands/host-local-writer-proof` signs a
nonce-bound view of the durable one-way mutation drain and its retained
counts. The authenticated GET `/api/v1/cron/os-scheduler-writer-proof` signs
the scheduler's durable drain and its complete, stable source inventory. It
does so only when all sources are supported and quiescent. The Control API
compares each proof with the current enrolled barrier. Neither proof settles
retained effects. `/api/v1/commands/mutation-inventory` exposes bounded
retained claim metadata, read only.
