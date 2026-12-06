# Ardent agents: New Agent, HiveMem and the service bridge

Magnus deploys and manages Ardent agents on fleet nodes. Each Ardent profile serves its management
API on loopback only; the node agent holds the profile token and the control API reaches the profile
through it. This guide covers creating an agent in one operation, enabling HiveMem memory, live task
streams, and how another product (such as an Ardent project workspace) uses the same bridge through
an Oathweave service identity.

Every route below needs a node agent that reports a `studio` level in its ping features and in
`capabilities` of `GET /api/v1/ardent/installations`:

| `studio` | Node agent supports |
|---|---|
| 1 | Sessions, task streams, streamed artifacts, New Agent and Enable HiveMem |
| 2 | Also missions, task pause and resume, previews, development history and notes, artifact manifests and session contexts (Ardent 2.2.0) |
| 3 | Also `skill-install`, which installs a HiveSkills catalog release onto a profile |
| 4 | Also the Ardent 3.2.0 runtime contracts: task recovery and lineage, execution context, artifact transfer v2 and imports, and `ARDENT_INSTANCE_REF` |
| 5 | Also the Ardent 3.4.0 operations: task list filters (`capabilities.task_filters: 1`), the metrics read, peer credential reload and management credential rotation |
| 6 | Also `model-credential-set`, which writes the Emberpath client key New Agent delivers; New Agent with an Emberpath alias needs it |
| 7 | Also the Lucent operator routes: the `plugins/lucent/…` reads and the `lucent-*` actions, see [Lucent operator routes](#lucent-operator-routes-studio-7) |

A request that needs a higher level than the agent reports answers 409 `AGENT_UPGRADE_REQUIRED`:
upgrade the agent from the console first. Level 2 features also need Ardent 2.2.0 or later on the
node; an older Ardent answers 404 for their routes. Level 4 features are also gated per profile, see
[Recovery, lineage and artifact transfer](#recovery-lineage-and-artifact-transfer-studio-4). Level 5
features need Ardent 3.4.0; see [Ardent 3.4.0 operations](#ardent-340-operations-studio-5).

Every request the node agent makes to a profile's management API sends `Authorization: Bearer <token>`,
which Ardent 3.4.0 requires (it refuses a bare token). Ardent 3.4.0 also refuses a management request
body above 1 MiB (413 `BODY_TOO_LARGE`). Every action body the node agent sends a profile stays under
it: 300 KB for `preview-submit`, 200 KB for everything else (configuration, identity, missions and the
definition install steps included). A `skill-install` archive (up to 1 MiB, base64) is unpacked by the
node agent itself; only the small enable request reaches Ardent. Magnus calls no plugin routes.

## New Agent

`POST /api/v1/ardent/agents` (ADMIN) creates, configures and starts a profile:

```json
{
  "nodeId": "node-1",
  "profile": "lead",
  "apiPort": 9911,
  "soul_md": "# Soul\n…",
  "identity_md": "# Identity\n…",
  "model": { "emberpath_alias": "general" },
  "emberpath_client_key": "<the client key created in Emberpath>",
  "skills": ["grounded-answers"],
  "hivemem": true,
  "artifacts_max_bytes": 67108864
}
```

- `apiPort` is optional; Magnus picks the first port from 9910 that no profile on the node uses.
- `model` is either `{ "emberpath_alias": "…" }`, served at the server's `MAGNUS_ARDENT_EMBERPATH_URL`
  (which its client key needs; see [agent dependencies](#agent-dependencies)), or `{ "base_url": "http://192.0.2.10:8080/v1", "model": "…" }` for any OpenAI-compatible endpoint.
  The model API key, when the endpoint needs one, stays in the profile's `.env` as
  `ARDENT_LLAMA_API_KEY`.
- `emberpath_client_key` is required with an `emberpath_alias`: Emberpath answers every model request
  without a client key with 401. See [the Emberpath client key](#the-emberpath-client-key).
- `hivemem` must be `true`: every agent created this way gets HiveMem memory.
- `artifacts_max_bytes` (1 KiB to 64 MiB) is written as `artifacts.max_bytes`. When it is omitted, a
  new agent gets 64 MiB, the node agent's default relay cap, instead of Ardent's 2 MiB default. Only
  Ardent 2.2.0 or later has the setting; older runtimes skip it, and say so in the `config-save`
  receipt when it was requested.
- On Ardent 3.4.0 or later, the configuration also gets `a2a.provider: { organization: Magnus, url:
  https://github.com/HiveMagnus/Magnus }`, the Agent Card provider every Ardent before 3.4.0 reported
  (3.4.0 names Ardent unless `a2a.provider` says otherwise). A provider the profile already sets is
  kept. Existing profiles are not changed; set `a2a.provider` in their configuration to name Magnus.

The answer is `202 { "operationId": "…" }`. The operation runs these steps in order:

| Step | What it does |
|---|---|
| `profile-create` | `ardent init` with the chosen port |
| `service-start` | Installs and starts `ardent@<profile>.service`, because Ardent serves its management API from the running gateway |
| `identity-soul`, `identity-identity` | Writes `SOUL.md` and `IDENTITY.md` (skipped when unchanged) |
| `hivemem-enroll` | Enrolls a HiveMem agent credential and writes it to the profile (below) |
| `config-save` | For an alias, first writes the Emberpath client key to the profile's `.env` (`model-credential-set`); then the model provider (`api_key_env: ARDENT_LLAMA_API_KEY` for an alias), `memory.provider: hivemem`, artifact limit |
| `skill-set` | Enables each requested skill that is not enabled yet |
| `service-restart` | Activates the configuration and the credential |
| `ready-probe` | Waits until the profile answers and `memory/status` reports `ready` |

`GET /api/v1/ardent/agents/operations/:id` returns the operation with one receipt per step, and
`GET /api/v1/ardent/agents/operations/:id/stream` sends an `operation` event on connect and after each
change, then `done`. Every step is audited (`ardent.agent.step`), as are the start
(`ardent.agent.deploy`), each resume (`ardent.agent.resume`) and the finish (`ardent.agent.complete`).

A failing step stops the operation with every receipt kept. `POST
/api/v1/ardent/agents/operations/:id/resume` reruns the failed step and the ones after it; finished
steps never run again. Only one operation per profile runs at a time. An operation left running by a
server restart can be resumed once it has been idle for two minutes. While a command owner holds the
node (below), resume answers 409 `COMMAND_OWNER_UNSETTLED` and says which action holds it and what to
do; a step that failed because of one names it in its error.

### The Emberpath client key

Emberpath serves `/v1` only to a client key, and creating one is a credential write that Emberpath
allows only a person who signed in recently (it asks again after 15 minutes) and never a service token.
So Magnus does not issue keys: create one in Emberpath (Client keys), preferably limited to the alias
(`allowedModels`) with the `models:read` and `inference:write` scopes, and pass it as
`emberpath_client_key`. New Agent then:

1. answers 400 `EMBERPATH_KEY_REQUIRED` ("Emberpath key missing") for an alias without a key, and 409
   `EMBERPATH_NOT_EXPLICIT` unless `MAGNUS_ARDENT_EMBERPATH_URL` is set: the key goes only to an
   explicitly configured Emberpath, never to one only the Hive Registry named;
2. needs a node agent at studio level 6 (`model-credential-set`), else 409 `AGENT_UPGRADE_REQUIRED`;
3. asks Emberpath `GET <MAGNUS_ARDENT_EMBERPATH_URL>/models` with the key and answers 422
   `EMBERPATH_KEY_INVALID` (401: unknown, disabled or expired), `EMBERPATH_KEY_FORBIDDEN` (403: missing
   scope) or `EMBERPATH_ALIAS_UNAVAILABLE` (the alias is not in the key's model list) before anything is
   created. When the server cannot reach Emberpath at that address (the agents may reach it where the
   server cannot), the operation goes on and the audit event says `emberpathClientKey: unchecked: …`;
4. holds the key in the server's memory only, until `config-save` has written it to the new profile's
   `.env` as `ARDENT_LLAMA_API_KEY` (mode 0600, by the root node agent). The key is never stored in the
   operation, audited, logged or returned; the `config-save` receipt records only
   `modelKeyConfigured: true`.

If the operation fails before `config-save` and the server restarted (or an hour passed), resume
answers 409 `EMBERPATH_KEY_REQUIRED`: resume with `{"emberpath_client_key": "…"}` in the body. Once
`config-save` has delivered it, resume needs no key and refuses one.

#### Set Emberpath key on an existing agent

`POST /api/v1/ardent/installations/:nodeId/profiles/:name/model-credential` (ADMIN, or a linked
service identity with an ADMIN's delegated token) sets or rotates the key of an agent that already exists, for
example one New Agent created before it delivered keys, or one whose key was rotated in Emberpath:

```json
{ "emberpath_client_key": "<the client key created in Emberpath>" }
```

The profile must be running, and its model an Emberpath alias at `MAGNUS_ARDENT_EMBERPATH_URL`:
`execution.backend: llamacpp` and `providers.llamacpp.base_url` that URL (with or without the final
slash). The alias is the profile's `providers.llamacpp.model`. Magnus answers before changing anything:

| Answer | When |
|---|---|
| 400 `EMBERPATH_KEY_REQUIRED` | The body has no `emberpath_client_key` (400 `VALIDATION_ERROR` for a malformed key or another field) |
| 409 `EMBERPATH_NOT_EXPLICIT` | `MAGNUS_ARDENT_EMBERPATH_URL` is not set |
| 409 `AGENT_UPGRADE_REQUIRED` | The node agent is below studio level 6 |
| 404 `NOT_FOUND`, 409 `PROFILE_NOT_RUNNING` | No such profile, or it is stopped |
| 409 `MODEL_NOT_EMBERPATH` | The profile's model is not an Emberpath alias at that URL |
| 422 `EMBERPATH_KEY_INVALID`, `EMBERPATH_KEY_FORBIDDEN`, `EMBERPATH_ALIAS_UNAVAILABLE` | Emberpath refused the key, as for New Agent |

Then it answers `202 { "operationId": "…" }` for an operation of kind `model-credential`:
`profile-check`, `config-save` (writes the key to the profile's `.env` as `ARDENT_LLAMA_API_KEY` with
`model-credential-set`, then sets `providers.llamacpp.api_key_env: ARDENT_LLAMA_API_KEY`; nothing else
in the configuration changes), `service-restart` (skipped when neither the key nor the configuration
changed) and `ready-probe` (the profile answers its status; HiveMem is not required). The start is
audited as `ardent.agent.model-credential` with the alias and whether Emberpath checked the key, never
the key itself. The key is held in memory only until `config-save`, and resume takes it again with 409
`EMBERPATH_KEY_REQUIRED` exactly as for New Agent. HiveXUI offers this as **Set Emberpath key** on the
agent's page.

## Failed actions and command owners

Every managed Ardent action owns the node's single execution slot through a command resource lease
([COMMAND_RESOURCE_LEASES.md](COMMAND_RESOURCE_LEASES.md)), labelled `ardent:<profile>:<action>`.

- A failure the node agent finished, such as a profile that did not reach the running state, answers
  422 from the agent (424 when Ardent itself answered with a server error). The agent signs it as a
  completed, failed operation, so the owner settles at once and the next action runs. Magnus answers
  503 `DEPENDENCY_UNAVAILABLE` with the reason.
- A request whose outcome nobody knows leaves the owner `unknown`: Ardent did not answer completely,
  an owner command (for example `systemctl`) had to be stopped at its timeout, or a context adoption
  step failed. Magnus answers 409 `ARDENT_OUTCOME_UNKNOWN`, and every later Ardent action on the node
  409 `RESOURCE_LEASE_CONFLICT`, each naming the command.

`GET /api/v1/ardent/installations` and `…/installations/:nodeId` list the held owners as
`commandOwners` (command ID, state, profile, action, deadline and `reconcilableAfter`), and say in
`commandReconciliation.configured` whether this server can sign a decision.

### Reconciling an unknown outcome

The standalone dashboard at `/ardent/installations` lists held commands and offers **Review
reconciliation** to an ADMIN after `reconcilableAfter`. Select the verified outcome, enter what
you checked (10 to 500 characters), then confirm the decision. HiveXUI offers the same recovery
on its Ardent installations page. Without a reconciliation key, only the node's own evidence
can settle the owner; the page says so. The server enforces ADMIN authorization in both consoles.

An ADMIN first establishes what the action did on the node: the unit's state and journal, the
profile's files, Ardent's own status. Then:

```json
POST /api/v1/ardent/installations/:nodeId/profiles/:name/action
{ "action": "command-reconcile", "target": "<commandId>",
  "body": { "disposition": "no_effect_verified", "reason": "Unit inactive; no start job in the journal." } }
```

`disposition` is `effects_verified` (it took effect, fully or partly) or `no_effect_verified`. The
action is node-wide; the profile segment only satisfies the route. ADMIN people only: a service
identity cannot reconcile. It settles nothing that may still be running:

1. The owner must be an Ardent action on this node, and its deadline must have passed by one minute.
2. A result or decision the node agent already holds settles it as that evidence.
3. With no receipt on the node, only the signed ledger trace (`magnus-server agents doctor --heal`)
   settles it, when it proves the request never ran; otherwise 409 `RECEIPT_ABSENT_UNPROVEN`.
4. A receipt the agent still runs answers 409 `COMMAND_IN_PROGRESS`.
5. Only an outcome the agent itself records as unknown takes the ADMIN's decision. The server signs it
   for that node with its server key, bound to the exact request and fence, the ADMIN, their reason
   and a digest of the node's Ardent inventory, and the node agent records it under its execution
   lock. An agent without a node key (explicit, deprecated `NODE_AUTH_MODE=compat` or `warn` only)
   needs the same `COMMAND_RECONCILIATION_SECRET` on the server and the agent instead; with neither
   the answer is 409 `RECONCILIATION_UNAVAILABLE`.

The command is never run again, and every attempt, settled or refused, is audited as
`ardent.command-reconcile` with the decision and reason.

A held owner that is not an Ardent action (a node command, listed as such on the installations
page) takes the same decision through `POST /api/v1/commands/:commandId/reconcile-resource` with
`{ "disposition": ..., "reason": ... }`, audited as `command.resource_reconcile`
([command resource leases](COMMAND_RESOURCE_LEASES.md#operator-api)). The installations page sends
it there for you.

## HiveMem

Magnus enrolls one HiveMem agent per profile through HiveMem's durable actor-credential API, with the
scopes `memories:read`, `memories:write`, `sessions:read` and `sessions:write` in one workspace. The
token goes straight to the node agent, which writes it into the profile's private `.env` (mode 0600)
as `ARDENT_HIVEMEM_TOKEN`. Magnus never stores, returns or logs it. The HiveMem agent ID is
`ardent-<profile>-<digest of node and profile>`.

Magnus calls HiveMem as its own service identity: an Oathweave machine client with the audience
`hivemem`, whose short-lived `client_credentials` tokens Magnus fetches and renews itself. HiveMem
links that client to a local principal (`HIVEMEM_OATHWEAVE_SERVICES_JSON`) allowed to enroll agents.
Before New Agent or Enable HiveMem starts, Magnus checks that it gets a token and that the agents'
workspace exists, creating it (owned by Magnus's principal) when it does not. A static HiveMem token
remains available for an installation without Oathweave.

Configure the control API:

| Variable | Purpose |
|---|---|
| `MAGNUS_ARDENT_HIVEMEM_URL` | HTTPS HiveMem base URL (before `v1/`) that Magnus calls |
| `MAGNUS_ARDENT_HIVEMEM_CLIENT_ID` | Oathweave machine client (audience `hivemem`) Magnus authenticates as |
| `MAGNUS_ARDENT_HIVEMEM_CLIENT_SECRET` | Its secret. Keep it on the server |
| `MAGNUS_ARDENT_HIVEMEM_TOKEN_URL` | HTTPS Oathweave token endpoint, for example `https://oathweave.example.com/api/v1/oauth/token` |
| `MAGNUS_ARDENT_HIVEMEM_SCOPE` | Optional: the permissions requested. Default `hivemem:admin:agents hivemem:workspaces:write hivemem:memories:read hivemem:memories:write hivemem:sessions:read hivemem:sessions:write` |
| `MAGNUS_ARDENT_HIVEMEM_ENROLLMENT_TOKEN` | Instead of the client: a HiveMem token with `admin:agents` and admin rights on an existing workspace. Keep it on the server |
| `MAGNUS_ARDENT_HIVEMEM_WORKSPACE_ID` | Workspace the agents join. Default `ardent-agents` with the client, which creates it; required with a token |
| `MAGNUS_ARDENT_HIVEMEM_AGENT_URL` | Optional: the URL agents use, when it differs (for example a suite ingress path) |
| `MAGNUS_ARDENT_HIVEMEM_CREDENTIAL_HOURS` | Credential lifetime, 1 to 720 hours (default 720) |

The client, its Oathweave policy and the HiveMem link belong together:

```text
# Oathweave
IAM_MACHINE_CLIENT_POLICIES={"magnus-hivemem":{"audience":"hivemem","permissions":["hivemem:admin:agents","hivemem:workspaces:write","hivemem:memories:read","hivemem:memories:write","hivemem:sessions:read","hivemem:sessions:write"],"lifetimeSeconds":300,"rotationOwner":"operator"}}
IAM_MACHINE_CLIENT_SECRETS={"magnus-hivemem":"<generated secret>"}
# HiveMem (issuer: Oathweave's native JWT_ISSUER)
HIVEMEM_OATHWEAVE_SERVICES_JSON=[{"issuer":"<JWT_ISSUER>","clientId":"magnus-hivemem","localId":"magnus-ardent","scopes":["admin:agents","workspaces:write","memories:read","memories:write","sessions:read","sessions:write"]}]
```

Merge these into existing values rather than replacing them. The Hive suite generates all of them for
a fresh installation with Magnus.

Without a URL and either the client or the token, New Agent and Enable HiveMem answer 503
`HIVEMEM_ENROLLMENT_UNAVAILABLE`. When Oathweave refuses the client they answer 503
`HIVEMEM_IDENTITY_UNAVAILABLE`, and when HiveMem refuses the workspace (the link lacks
`workspaces:write`, or an existing workspace is one Magnus does not administer) 503
`HIVEMEM_WORKSPACE_UNAVAILABLE`, before anything on the node changes. A `hivemem-enroll` step that
fails later names the same codes, or `HIVEMEM_ENROLLMENT_FAILED` with HiveMem's answer. A service
token HiveMem rejects is replaced once.

A retried step repeats its stored request, so HiveMem replays the same credential within its
fifteen-minute receipt window. After that, or when the agent ID already exists in HiveMem, the step
issues a replacement: a renewal with a fresh deadline where HiveMem supports it (its capabilities
report `actor_credential_renewal`), otherwise a rotation, which keeps the agent's first deadline.

### Credential renewal

HiveMem agent credentials last at most 720 hours. Magnus records each credential it delivers (agent,
workspace and deadline, never the token) and a background job in the control API renews it once half
its lifetime has passed, so agents keep their memory without being enrolled again:

1. HiveMem's `renew` action issues a new credential with a new deadline. The agent's previous one keeps
   working for a day, then stops. The request needs nothing beyond what enrollment needs.
2. The node agent writes it into the profile's `.env` (`hivemem-credential-set`).
3. A running gateway switches to it through Ardent's credential reload (`hivemem-credential-reload`,
   `POST /api/v1/memory/credential/reload`), which re-reads only `ARDENT_HIVEMEM_TOKEN` without
   interrupting tasks. An Ardent or node agent without that route is restarted instead. A stopped
   profile reads the new credential when it starts.
4. Magnus checks that the agent reports HiveMem ready and audits `ardent.hivemem.renew` with the old and
   new deadlines and how the credential was activated.

A failure before a request is prepared is retried after 15 minutes, doubling up to every six hours. Once a request
is prepared, Magnus persists its exact wire policy (including scopes, display name, absolute expiry
and grace), operation key and destination/principal binding before contacting HiveMem. Every retry
reuses that request, even after a server restart or a node write whose response was lost. The renewal
counter advances only after delivery and activation succeed. Claims and writes are fenced by a
unique lease token; expired claims may replay the same request, and a stale worker cannot complete
or overwrite a replacement enrollment. Adoption of earlier enrollments never overwrites a tracked row.

The job checks every minute and retries pending requests every minute: HiveMem's encrypted token
receipt lasts only 15 minutes. Failures are audited and raised as an
`ardent.hivemem.renewal_failed` notification, which is critical within three days of the deadline. A
profile with a New Agent or Enable HiveMem operation running is left to that operation. A profile that
no longer exists on its node is no longer renewed (`ardent.hivemem.untrack`). Profiles enrolled before
Magnus recorded credentials are adopted from their enrollment receipts. Renewal needs a HiveMem with
`actor_credential_renewal`; with an older one each attempt fails with `HIVEMEM_RENEWAL_UNSUPPORTED`.

A 409 digest/owner conflict, a 410 expired/acknowledged receipt, or a destination/principal change
holds the operation for explicit recovery and raises a critical notification. No new key, credential
or extended grace is generated automatically. HiveMem cannot replay a token after its receipt expires;
access cannot be guaranteed through an outage longer than that window. An ADMIN must inspect the node
and memory status, reconcile any unknown command owner as above, and explicitly start **Enable HiveMem**
(the ADMIN endpoint below) to authorize a replacement. Do not simply clear the hold or edit its request.

For rollout, stop **all** control API renewal workers before applying migration
`20261108060000_ardent_hivemem_retry`, then start only updated workers. It adds nullable pending-request
and lease fields plus a recovery flag; it retains existing agent identities, counters and deadlines.
Pristine and successfully completed rows remain eligible. Legacy failed or in-flight attempts are held:
their exact requests were never stored, so their outcomes cannot safely be inferred. Inspect their
`lastError` in profile credential status and use the explicit ADMIN recovery path. Back up the database
before migration. A code rollback also requires stopping every worker; an old worker cannot honor
these holds or pending plans, so keep renewal disabled until the retry-capable version is restored.

The native receipt regression can run against a built HiveMem package (no deployed service):

```bash
TEST_DATABASE_URL=postgresql://postgres@localhost:5432/magnus_ideas_renewal \
HIVEMEM_CONTRACT_ROOT=/opt/test/hivemem-server \
npm run test:integration --workspace services/control-api -- src/services/ardent-hivemem-renewal.integration.test.ts
```

The database must be disposable and migrated; `HIVEMEM_CONTRACT_ROOT` must contain the real
`dist/src/{store,server,auth}.js` from HiveMem with credential renewal support. The test spawns separate
worker processes, uses PostgreSQL claims and the native HTTP receipt/digest behavior, and checks
response loss, restart, receipt expiry, delivery ambiguity, concurrency and stale-worker takeover.

Every profile in `GET /api/v1/ardent/installations`, `GET /api/v1/ardent/installations/:nodeId` and
`GET /api/v1/ardent/profiles` carries `hivemem`: `null` when Magnus manages no credential for it, or
`{agentId, workspaceId, expiresAt, lastRenewedAt, lastAttemptAt, nextRenewalAt, failures, lastError,
state}` where `state` is `ok`, `renewal-failing` or `expired`. An expired credential needs Enable
HiveMem again (an adopted identity instead needs a reissued credential, see below). Servers older
than credential renewal leave the field out.

### Renew a HiveMem identity Magnus did not enroll

A profile that got its HiveMem agent before New Agent existed, or outside Magnus, keeps that agent:
its memories belong to it. Enable HiveMem would enroll a new, empty agent beside it. To have Magnus
renew the agent the profile already uses, without changing it:

1. HiveMem must be 1.15.0 or later: it must advertise `actor_credential_renewal` and
   `actor_credential_assignment` (`assign-v1`, new in HiveMem 1.15.0) in
   `GET v1/capabilities` (the second lets an administrator make an operator the operator of record of
   an agent that operator did not enroll).
2. A HiveMem administrator assigns Magnus as operator of record of the agent, naming Magnus's
   operator string exactly. Magnus reads it from HiveMem (`credential_operator` in `GET v1/auth/me`,
   asked with its own HiveMem settings) and prints it, and nothing else, with:

   ```bash
   magnus-server ardent hivemem operator --env-file /etc/magnus-server/server.env
   ```

   It is the issuer of Magnus's HiveMem credential, a colon and the local ID, for example
   `https://identity.example.com:magnus-fleet`: an identifier, not a credential. `adopt` prints it
   too, with the assign request for the agent, also on a `--dry-run`, so a dry run before the
   assignment gives the administrator the request to send.
3. On the server, with the env file the server starts with:

   ```bash
   magnus-server ardent hivemem adopt node-1.example.com writer \
     --agent ardent_writer --workspace default \
     --expires-at 2027-01-02T03:04:05Z --issued-at 2026-12-03T03:04:05Z \
     --env-file /etc/magnus-server/server.env --dry-run
   ```

   Drop `--dry-run` to record it. `--expires-at` is the deadline of the credential the profile holds
   now; `--issued-at` is when it was issued and defaults to now. The first renewal is due halfway
   between the two, as for any credential.

The command refuses, and records nothing, unless the node is managed and has the profile, the profile
reports HiveMem ready with exactly this agent and workspace, Magnus does not already renew the profile
as another identity or this identity for another profile, and HiveMem advertises both capabilities to
Magnus's own HiveMem settings. Adopting the same identity again changes nothing and prints the record
with the state of its renewal: when the renewal is held for recovery or the credential expired, the
command says so, prints the `recover` command below and exits 1.
It writes the audit event `ardent.hivemem.adopt` (node, profile, agent, workspace and deadlines, never a
token). Nothing is issued or sent to the node: the first renewal is the first time Magnus acts.

The exchange with HiveMem (capabilities, operator string, refusal before the assignment, renewal of
the same identity in `default` after it, the refusal to add a permission, and that a renewal request
abandoned by a recovery cannot bring a credential back after a reissue) is checked against a
built HiveMem with operator assignment, without a database:

```bash
HIVEMEM_CONTRACT_ROOT=/opt/test/hivemem-server \
npm run test:integration --workspace services/control-api -- src/services/ardent-hivemem-adopt.contract.integration.test.ts
```

What to know before adopting:

- The command cannot see whether the administrator made the assignment. Without it the first renewal
  fails (HiveMem answers 403), raises `ardent.hivemem.renewal_failed` and is retried; the profile keeps
  the credential it has until its deadline.
- A renewal asks for `memories:read`, `memories:write`, `sessions:read` and `sessions:write`. HiveMem
  refuses a renewal that would add a permission the agent does not hold, or one Magnus's own HiveMem
  identity does not hold, and an agent that held more gets a credential with these four.
- A renewal sets the agent's display name to `Ardent <profile> on <node>` and its description to
  `Ardent profile managed by Magnus`. The agent id, workspace and memories do not change.
- Magnus creates and checks only its own workspace (`MAGNUS_ARDENT_HIVEMEM_WORKSPACE_ID`, default
  `ardent-agents`). It never posts the workspace of an adopted agent.
- When an adopted credential expires or is held for recovery, recover it as described below. Do not
  run Enable HiveMem on the profile: that enrolls a new identity. The notification says so for an
  adopted identity.

#### Recover an adopted identity whose renewal stopped

Magnus stops renewing an adopted identity in two cases, and raises a notification for each:

- **Held for recovery.** HiveMem refused a renewal for good (HTTP 409 or 410), or Magnus's HiveMem
  settings changed while a renewal was prepared. Magnus cannot tell whether a credential was issued, so
  the renewal job skips the record until an administrator recovers it.
- **Expired.** The credential's deadline passed before a renewal succeeded.

Running `adopt` again does not restart it: the record exists, so `adopt` changes nothing. To restart it:

1. A HiveMem administrator reissues the agent's credential (a rotation of the same agent in the same
   workspace) and checks that Magnus is still the agent's operator of record.
2. Deliver the new credential to the profile, and wait until the profile reports HiveMem ready.
3. On the server:

   ```bash
   magnus-server ardent hivemem recover node-1.example.com writer \
     --expires-at 2027-02-01T03:04:05Z \
     --env-file /etc/magnus-server/server.env --dry-run
   ```

   Drop `--dry-run` to record it. `--expires-at` is the deadline of the credential the profile holds
   now; `--issued-at` is when it was issued and defaults to now.

`recover` takes no `--agent` or `--workspace`: it recovers the identity on record, so it cannot move a
profile to another identity. It runs the same checks as `adopt` against that identity (managed node,
the profile reports HiveMem ready with exactly the recorded agent and workspace, both HiveMem
capabilities) and refuses, changing nothing, when there is no record (use `adopt`), when the profile now
uses another identity, when Magnus enrolled the identity itself (use Enable HiveMem for those: Magnus
issues their replacement itself), or while a renewal is in progress. In one statement it then records the
new deadlines, clears the failure count, the last error, the hold, the prepared renewal request and any
spent claim, and writes the audit event `ardent.hivemem.recover` (node, profile, agent, workspace, the
new deadlines and the state it replaced, never a token or a request key). The agent id, workspace,
renewal count and memories do not change.

When the record was held, or a prepared renewal request is abandoned, the next renewal runs on the
job's next pass instead of at half-life. A profile can report ready with a credential that works only
because of a grace period; an immediate renewal replaces it, or fails and notifies within minutes
instead of halfway through the new lifetime. An expired record that was not held is due at half-life,
as after `adopt`.

Abandoning the prepared request cannot bring an old credential back. Its key exists only in the
record and is cleared with the hold, so Magnus never sends it again; a renewal started before the
recovery lost its claim and can no longer write the record or reach the node; and HiveMem answers a
request it already knows with its stored receipt or HTTP 410, never with a second credential. The
administrator's reissue also ended every credential issued before it.

### Enable HiveMem on an existing agent

`POST /api/v1/ardent/installations/:nodeId/profiles/:name/hivemem` (ADMIN) backfills an agent created
before New Agent. The profile must be running. Its steps are `profile-check`, `hivemem-enroll`,
`config-save` (memory only; the model is left alone), `service-restart` and `ready-probe`, with the
same receipts, audit and resume as New Agent.

## Sessions, tasks and live streams

- `POST …/profiles/:name/action` with `{"action": "session-open", "body": {"key": "…", "reset": false}}`
  opens or resets a keyed Ardent session.
- `{"action": "task-submit", "body": {"prompt": "…", "idempotency_key": "<uuid>", "session_id": "<uuid>"}}`
  submits a task, optionally in that session. The answer proves admission only.
- `GET …/profiles/:name/tasks/:taskId/stream` relays the task's server-sent events unbuffered:
  `task.text` (the current step's text on connect), `task.delta` (live reply text), `task.event`
  (journal events, with an id) and `task.done`. Ardent ends a stream after 60 seconds, and the node
  agent ends one after 60 seconds without data. Reconnect with `after` or `Last-Event-ID` set to the
  last `task.event` id. Live text needs an Ardent that streams it; older ones send journal events only.
- `GET …/profiles/:name/artifacts/:sha256` streams artifact bytes up to the node agent's
  `MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES` (64 MiB by default).

## Missions, pause, previews and development (studio 2)

All of these go through `POST …/profiles/:name/action`, or the profile resource reads, and need a
node agent at `studio` level 2 and Ardent 2.2.0. Magnus checks each body against the shapes in
`@hivemagnus/magnus-contracts` before it reaches the node, and the node agent and Ardent check it
again. For these actions Ardent's own 400, 404 and 409 answers come back with that status.

| Action | Body | Ardent route |
|---|---|---|
| `session-open` with `context` | `{"key": "…", "context": "direct" \| "mission" \| "preview"}` | `POST /api/v1/sessions` |
| `mission-submit` | `{"session_id"?, "objective", "mission", "context_items"?, "labels"?, "idempotency_key"}`, at most 200 KB | `POST /api/v1/missions` |
| `task-pause`, `task-resume` | none; the task ID is the `target` | `POST /api/v1/tasks/:id/pause\|resume` |
| `preview-submit` | `{"prompt", "overrides"?: {"soul"?, "identity"?, "skills_enabled"?, "model"?}, "session_id"?, "idempotency_key"?}`, at most 300 KB | `POST /api/v1/preview/tasks` |
| `development-note` | `{"kind", "title", "body", "sources"?, "author"?: "operator" \| "agent"}` | `POST /api/v1/development` |

- `mission` is an Ardent TeamMission 1.0 (`id`, `revision`, `parent_task`, `constraints`,
  `allowed_actions`, `resources`, `deadline`, `acceptance_criteria`, `expected_artifacts`). Its
  `resources` grant tools (`tool:artifact_write`, …) and project memory (`project:<id>`). Context
  items may hold 64 KiB of text in all. A mission's `session_id` must come from a session opened with
  context `mission`; a direct session answers 400.
- Missions and previews answer a task admission (`task_id`, `state`) and stream on
  `…/tasks/:taskId/stream` like any task. Their journal adds the `task.event` kinds `mission`,
  `team_handoff`, `team_ask_user`, `team_propose_decision`, `artifact_registered`,
  `development_note`, `team_result`, `team_result_rejected`, `pause_requested`, `paused`, `resumed`
  and `preview`.
- Pause takes effect at the task's next step boundary, and its deadline keeps running. Pausing a
  finished task answers 409. Both actions answer `{task_id, state, admission: "open" | "paused"}`.
- A preview runs unsaved soul, identity, skill or model changes without writing memory, identity,
  configuration or development records; its artifacts expire after 24 hours.

Reads:

- `GET …/profiles/:name/tasks/:taskId/artifacts`: the current manifests of a task's artifacts.
- `GET …/profiles/:name/artifacts/:sha256/manifest`: the newest manifest for one digest.
- `GET …/profiles/:name/development?after=&limit=&kind=`: the agent's development history,
  `{records, next}`; pass `next` back as `after`.
- `GET …/profiles/:name/sessions?context=mission` lists sessions of one context.

The audit keeps a mission's ID, revision, session and idempotency key, a preview's session and the
names of its overrides, and a note's kind. It never records objectives, context items or identity
texts.

## Recovery, lineage and artifact transfer (studio 4)

Ardent 3.2.0 adds execution recovery, execution ancestry (lineage) and artifact transfer v2. With a node
agent at `studio` level 4, each profile in `GET /api/v1/ardent/installations[/:nodeId]` carries its
Ardent `version` and `capabilities`, which the node agent derives from the profile's `GET /api/v1/status`
(its `recovery` counts and `capabilities.artifact_transfer`), or from the installed package version when
the profile is stopped (`ardentProfileCapabilities()` in the contracts):

| Capability | Level | Name (Registry, C5) | Needs |
|---|---|---|---|
| `recovery` | 1 | `ardent.recovery.v1` | Ardent 3.2.0 |
| `lineage` | 1 | `ardent.lineage.v1` | Ardent 3.2.0 |
| `artifact_transfer` | 2 | `artifact-transfer.v2` | Ardent 3.2.0 |

A profile below what a route needs answers 409 `unsupported_capability` with `error.details`
`{capability, required_version: "3.2.0", installed_version}`. Its other routes and actions are
unchanged, so cancel, pause, streams and the `.bin` artifact download keep working on an older profile.

| Route or action | Capability | Ardent route |
|---|---|---|
| `GET …/tasks/:taskId/recovery` | `recovery` | `GET /api/v1/tasks/:id/recovery` (404 when the task was never interrupted) |
| `task-recovery`, the task ID as `target`, `{action, call_id?, result?, note?, deadline_seconds?}` | `recovery` | `POST /api/v1/tasks/:id/recovery` |
| `GET …/tasks/:taskId/lineage` | `lineage` | `GET /api/v1/tasks/:id/lineage` |
| `GET …/artifacts/:sha256/content` (Range, If-Range) | `artifact_transfer` | `GET /api/v1/artifacts/:sha256/content` |
| `GET …/artifacts/:sha256/renditions`, `…/manifest/v2` | `artifact_transfer` | the same paths |
| `GET …/artifacts/imports?limit=`, `…/artifacts/imports/:id` | `artifact_transfer` | the same paths |
| `artifact-import`, `{peer_id, a2a_task_id, artifact_id, task_id?}` | `artifact_transfer` | `POST /api/v1/artifacts/imports` (answered as an admission) |

`task-recovery` and `artifact-import` have the access of `task-pause`: ADMIN people, and a linked
service identity with its own token. The audit keeps a decision's action, call and deadline, and
an import's peer, task and artifact IDs, never a decision's result or note.

The content route streams the artifact with its media type and `Content-Disposition` (its name),
`Accept-Ranges`, `ETag: "<sha256>"`, `Repr-Digest` and `X-Content-SHA256`. One `Range` answers 206 with
`Content-Range`, an unsatisfiable one 416 with `Content-Range: bytes */<size>`. The node agent refuses
an artifact whose whole size is above `MAGNUS_AGENT_ARDENT_ARTIFACT_MAX_BYTES`, also when it is fetched
in ranges.

Execution context: `task-submit`, `mission-submit` and `preview-submit` take an optional top-level
`execution` (hive-common execution context v1), or read it from the `x-hive-execution` header. Magnus
passes it to a profile with `capabilities.lineage` 1, in Ardent's body and as `x-hive-execution`, and
drops it otherwise; an invalid context is dropped, never refused. `x-request-id` and `traceparent` (with
Magnus's span as parent) reach the profile on these actions and on profile reads.

Instance reference: Ardent names its own instance in execution references with `ARDENT_INSTANCE_REF`
(default `local.<profile>`). Magnus writes `ARDENT_INSTANCE_REF=<node id>.<profile>` into the profile's
`.env` when New Agent or a definition install creates the profile, before its first start, and into
every profile of the node after a `package-install`. It applies when the profile next starts. A
reference longer than Ardent accepts (96 characters) is not written, and the profile keeps the default.

## Ardent 3.4.0 operations (studio 5)

These need a node agent at `studio` level 5 (409 `AGENT_UPGRADE_REQUIRED` otherwise) and Ardent 3.4.0 on
the profile; an older Ardent answers 404, or ignores the task filters.

- **Task list pages and filters.** `GET …/profiles/:name/tasks` returns `{tasks, next}` from Ardent 3.4.0;
  pass `next` back as `after` for the following page (`limit` sets the page size). The filters `state`
  (comma-separated), `context` (`direct`, `peer`, `scheduled`, `mission` or `preview`), `caller`,
  `since` and `until` (epoch milliseconds or ISO 8601) combine. Magnus checks each value
  (`ARDENT_TASK_FILTER_QUERY` in the contracts) and refuses a filter on an older agent instead of
  listing unfiltered tasks. The installation report carries `capabilities.task_filters: 1`, which
  `@hivemagnus/ardent-client` needs before it sends filters through Magnus.
- **Metrics.** `GET …/profiles/:name/metrics` (ADMIN people) answers the profile's OpenMetrics text as
  is, with its media type and no JSON envelope: tasks by state, open recoveries, job windows, delivery
  states, A2A rate-limit refusals and Mattermost catch-up ages.
- **Peer credential reload.** `{"action": "peer-credential-reload", "body": {"overlap_seconds": 300}}`
  (ADMIN people) has the running profile re-read its A2A peer tokens from its `.env`
  (`POST /api/v1/credentials/peers/reload`); a replaced inbound token stays valid for
  `overlap_seconds` (0 to 3600, Ardent's default 300). The peer list itself still needs a restart.
  Ardent's 409 (the A2A surface is not running) and 422 (an invalid peer set; the tokens in use stay)
  come back with that status.
- **Management credential rotation.** `{"action": "management-credential-rotate", "body":
  {"overlap_seconds": 300}}` (ADMIN people) rotates a running profile's management token without a
  restart. The node agent reads that token from the profile's `.env` for every request, so it writes
  a new random token there and then switches the gateway to it
  (`POST /api/v1/credentials/management/reload`), authenticated with the token still in use. The
  answer is `{profile, tokenEnv, rotated, changed, previousValidUntil}`; the token never leaves the
  node. When Ardent refuses (for example 409 for a token the service environment sets), the previous
  token is written back; when the outcome is unclear, the token the gateway accepts is kept. Requests
  that read the file in the moment between the write and the switch may be refused once. A token the
  node agent's own environment supplies is not rotated this way.

## HiveSkills skill install

`{"action": "skill-install", "body": {"source": "hiveskills", "name": "web-research", "version": "1.2.0"}}`
installs a skill from the HiveSkills catalog onto a profile. It needs `MAGNUS_ARDENT_HIVESKILLS_URL`
(the HTTPS registry base URL, which this server must trust; use `NODE_EXTRA_CA_CERTS` for a private
CA), a node agent at `studio` level 3, and ADMIN (or a service with an ADMIN's delegated token). There is no
`target`. Optional fields: `channel` (`stable`, the default, or `canary`), and `enable: true` with
`revision`, the configuration revision from `GET …/config`, to enable the skill in the same step.

1. The Control API reads the catalog entry (`GET /v1/skills/:name`). The requested version must be the
   release promoted on the channel, or it answers 409 `SKILL_VERSION_UNAVAILABLE` naming the promoted
   one; a skill the catalog lacks answers 404.
2. It downloads that release's archive and checks it the way the HiveSkills Hermes bridge does: its
   SHA-256 must equal the catalog digest and the registry's `X-Content-SHA256` header. HiveSkills
   releases are immutable and unsigned, so the catalog digest over verified HTTPS is the trust anchor.
   The archive may hold only regular files and directories (safe relative paths, no duplicates) under a
   root `SKILL.md` whose front matter Ardent indexes under the requested name, within 1 MiB
   compressed, 4 MiB unpacked and 256 entries. A failure answers 422 `SKILL_ARCHIVE_INVALID`.
3. It sends the node agent the request with the digest and archive, never bytes from the caller. The
   agent checks the digest and the archive again, then, as the Ardent owner (never as root), extracts it
   into a hidden staging directory in the profile's first skill directory, makes it private to the
   owner, writes a `.hiveskills.json` receipt (source, version, digest) and swaps it in for any earlier
   copy. It replaces only a skill directory that carries that receipt: a local skill of the same name
   answers 409 `SKILL_CONFLICT` and is left alone. The same digest again changes nothing.
4. With `enable`, the agent calls Ardent's `PUT /api/v1/skills/:name` with the revision. If that fails
   (a stale revision, or a profile that is not running), the skill stays installed and the answer says
   why in `enable_error`; enable it from the skill list.

### Pinned releases

HiveSkills releases are immutable, but only the one promoted on a channel is public. With
`"pinned": true`, `skill-install` accepts that exact version even when it is not promoted. Magnus then
reads it through the HiveSkills pinned-release routes (`skills.pinned-release.v1`): first
`GET /v1/skills/:name/releases/:version` for the digest HiveSkills states, then the archive, both with
`?target=<MAGNUS_ARDENT_HIVESKILLS_TARGET>` and that target's bearer token from
`MAGNUS_ARDENT_HIVESKILLS_TARGET_TOKEN_FILE`. HiveSkills serves them only for skills it assigns to that
target. The archive's SHA-256 must equal the stated digest and its `X-Content-SHA256` header, which the
pinned route always sends. A promoted version is still fetched anonymously. The token is sent only to the
explicitly configured `MAGNUS_ARDENT_HIVESKILLS_URL`: when Magnus uses a HiveSkills the Hive Registry
resolved, a pinned version that is not promoted answers 409 `SKILL_VERSION_UNAVAILABLE` naming
`MAGNUS_ARDENT_HIVESKILLS_URL`, and the discovered endpoint never receives an `Authorization` header.
Without a target, a pinned version that is not promoted answers 409
`SKILL_VERSION_UNAVAILABLE` and says which settings are missing; a target HiveSkills refuses (an
unassigned skill or a wrong token) answers the same code with the HTTP status. `pinned` stays with the
Control API: the node agent receives the same body as before. Without `MAGNUS_ARDENT_HIVESKILLS_URL`,
Magnus installs promoted releases from the HiveSkills the Hive Registry lists
([agent dependencies](#agent-dependencies)).

The answer is `{source, name, version, sha256, files, changed, enabled, revision, enable_error,
activation_required}`; `revision` is the new configuration revision when the skill was enabled. Like
any skill change, it applies once the profile restarts. The audit records the skill, version, channel,
digest and file count, and a failed fetch is audited before anything reaches the node.

## Agent dependencies

Ardent agents use three optional products: HiveMem for memory, HiveSkills for skills and Emberpath for
model aliases. `GET /api/v1/ardent/dependencies` (ADMIN, or a linked service identity; `hive.sh doctor`
and `hive.sh ardent status` print it) says how Magnus resolved each one:

```json
{ "success": true, "data": [
  { "name": "hiveskills", "status": "usable", "source": "registry", "endpoint": "https://hiveskills:4030/", "capabilities": ["skills.pinned-release.v1"] },
  { "name": "emberpath", "status": "unsupported", "source": "override", "endpoint": "https://models.example.com/v1", "capabilities": [],
    "reason": "emberpath 2.5.3 does not offer emberpath.execution-trace.v1; its endpoint is still used" },
  { "name": "hivemem", "status": "awaiting_configuration", "source": "registry", "endpoint": "https://hivemem:18790/", "capabilities": ["memory.v1"],
    "reason": "Found in the Hive Registry. Magnus sends its HiveMem enrollment credential only to an explicitly configured HiveMem: set MAGNUS_ARDENT_HIVEMEM_URL=https://hivemem:18790/ …" }
] }
```

Resolution, per dependency:

1. **Override.** `MAGNUS_ARDENT_HIVEMEM_URL`, `MAGNUS_ARDENT_HIVESKILLS_URL` or `MAGNUS_ARDENT_EMBERPATH_URL`
   always wins.
2. **Registry.** Otherwise, with `MAGNUS_HIVE_REGISTRY_URL` and `MAGNUS_HIVE_REGISTRY_TOKEN_FILE` (the
   registry's read credential; `MAGNUS_HIVE_REGISTRY_ALLOW_HTTP=true` for an `http://` registry on its
   private network), the product's `GET /v1/products/{id}/connection`: the internal `api` endpoint for
   HiveMem and HiveSkills, the internal `model` endpoint plus `/v1` for Emberpath, and its
   `serviceCapabilities`. An entry with `confirmed: false` counts only when the version the product
   reports at `health/live` is its `since` or newer. Registry capabilities apply to an override only at
   the same address.
3. **None.** Otherwise `missing` with `source: none`, naming the settings to set.

Each resolved endpoint is probed at `health/live` (no credential is sent). `status` is `usable`;
`missing` when nothing is configured or the endpoint does not answer (with the reason);
`unsupported` when it answers but lacks a capability Magnus expects of it (Emberpath:
`emberpath.execution-trace.v1`), whose endpoint is still used; or `awaiting_configuration` for an
unusable setting, an HTTP HiveSkills, an explicit HiveMem for which Magnus has no enrollment credential
of its own, or a HiveMem found only in the Registry. The report is rebuilt every five minutes and on `?refresh=true`.

**Credentials go only to explicitly configured endpoints.** Magnus never sends a credential of its own
to an endpoint only the Registry named:

- HiveSkills: a Registry-resolved HiveSkills serves `skill-install` and definitions for promoted
  releases, which need no credential. Pinned releases that are not promoted, which need the target
  token, are read only from `MAGNUS_ARDENT_HIVESKILLS_URL`.
- HiveMem: enrollment sends Magnus's Oathweave client token or enrollment token, so it uses only
  `MAGNUS_ARDENT_HIVEMEM_URL`. A HiveMem found only in the Registry is reported
  `awaiting_configuration`, with the setting to add.
- Emberpath: the dependency report and the export resolve a Registry-resolved Emberpath when
  `MAGNUS_ARDENT_EMBERPATH_URL` is unset, but an alias needs an Emberpath client key, which Magnus
  checks (`GET models` with the operator's key) and delivers only with an explicitly configured
  Emberpath. With a Registry-resolved one, New Agent answers 409 `EMBERPATH_NOT_EXPLICIT` and a
  definition's preflight reports `SECRET_UNBOUND`. Magnus sends Emberpath no credential of its own.

A Registry-resolved endpoint reported `missing` is never used. Discovery never enrolls, installs or
enables anything, and grants nothing: a resolved endpoint is only available. A managed node's agents must be able to
reach the endpoint written into their configuration; when they reach a product at another address,
set the override (or `MAGNUS_ARDENT_HIVEMEM_AGENT_URL`).

Magnus does not write observations to the Registry, so it does not publish per-installation Ardent
capabilities there; `GET /api/v1/ardent/installations` reports them.

## Portable agent definitions

A `hive-agent-definition/1` (`@hivemagnus/magnus-contracts/agent-definition`) describes a complete
agent so another installation can recreate it: the persona, the runtime package and version, the
reviewed extension packages it loads and the HiveSkills releases it uses (by reference and digest), the
portable configuration (backend, `deadline_seconds`, `max_parallel_tasks`, `max_parallel_tool_calls`,
the Emberpath model alias, `artifacts.max_bytes`) and what a target must bind. Channels are always
`excluded`, and `excludes` is always `["history", "memory", "sessions", "artifacts"]`: a definition is
not a state migration. `sha256` is the SHA-256 of the canonical JSON (sorted keys, no whitespace) of the
definition without `sha256`; `persona.sha256` that of `{soul_md, identity_md}`. Each extension may list
the plugin specifiers the profile loads from it (`plugins`, the package name when omitted), an
addition to the planned shape. `verifyAgentDefinition()`, `sealAgentDefinition()` and
`credentialLikePaths()` are exported with the schema.

Credentials are never carried. A definition or a request that holds a credential-like string (API
keys, npm or GitHub tokens, a JWT, a bearer header, a private key, a URL with a password; the guard
ArdentStudio templates use) is refused with 422 `DEFINITION_CONTAINS_CREDENTIAL` and the JSON paths;
the only exception is an install or validate request's own `emberpath_client_key`.
Secrets appear only as `requirements.secrets[].env_name`. All three routes need ADMIN, or a service
identity with an ADMIN's delegated token, like New Agent.

**Export.** `GET /api/v1/ardent/installations/:nodeId/profiles/:name/definition` answers
`{definition, omitted}`. It reads the persona, the configuration, the profile's `.hiveskills.json`
receipts and the node's reviewed extensions (`extension-bundle.json`, bound to the package receipt,
which the node agent now reports as `extensions` in its inventory). Skills are the enabled HiveSkills
releases; extensions are the retained packages the profile's `plugins` load. The model becomes an
alias only when it points at Magnus's Emberpath. `requirements.bindings` are `hivemem`, `model`
(`emberpath_alias`), `hiveskills` (when there are skills), and, not required, `channel:<name>` for each
enabled channel and `peers`. The model provider's `api_key_env` becomes a secret requirement. Memory
settings, provider URLs, channel settings and their tokens stay behind. `omitted` lists what could not
be carried: local skills, plugins outside a reviewed extension, a model that is not an alias, channels
and peers. A node agent that reports neither extensions nor skill receipts answers 409
`AGENT_UPGRADE_REQUIRED`.

**Validate.** `POST /api/v1/ardent/agent-definitions/validate` with `{definition, nodeId, bindings?,
emberpath_client_key?}` checks the definition (422 `DEFINITION_INVALID` for a bad shape or digest)
and answers the preflight `{ok, problems: [{code, detail}]}`:

| Code | When |
|---|---|
| `MISSING_BINDING` | A required binding is absent, or its target is unusable: HiveMem enrollment not configured or another workspace, no Emberpath (or it does not answer), no HiveSkills |
| `SKILL_VERSION_UNAVAILABLE` | HiveSkills will not serve that release to Magnus (not promoted and no target, refused, absent) or states another digest |
| `EXTENSION_NOT_REVIEWED` | The node has no reviewed, retained extension with that name, version, integrity and package tree digest; add it to the node's extension bundle through the package review first |
| `RUNTIME_INCOMPATIBLE` | Another runtime package, another major version or an older version on the node, or a backend New Agent does not provision (`codex`) |
| `CAPABILITY_MISSING` | A `runtime.required_capabilities` entry the node's Ardent installation (`ardent.recovery.v1`, `ardent.lineage.v1`, `artifact-transfer.v2`, from its `capabilities`) or a resolved dependency (the others) does not report |
| `SECRET_UNBOUND` | A named secret has no `secret:<ENV_NAME>` binding of `provided` (the target profile's environment supplies it) or `none` (run without it), or is bound `provided` while the Emberpath in use was only found through the Hive Registry. For a `llamacpp` definition: "Emberpath key missing" without `emberpath_client_key`, a key with an Emberpath that is not explicitly configured, a key Emberpath refuses, or the model-key secret bound `none` |

Without `bindings`, every required binding is reported missing. A binding the definition does not
require answers 400.

**Install.** `POST /api/v1/ardent/agent-definitions/install` with `{definition, nodeId, name, bindings,
apiPort?, emberpath_client_key}` runs the preflight first. Any problem answers 409 `PREFLIGHT_FAILED`
with the report in `error.details.problems`, and nothing is created. Bindings: `hivemem` is `default` or Magnus's HiveMem
workspace; `model` is the Emberpath alias; `hiveskills` is `default`; each `secret:<ENV_NAME>` is
`provided` or `none`. Magnus sets no other secret value: the model-key secret (the exported
`providers.llamacpp.api_key_env`) is satisfied by `emberpath_client_key`, which the preflight checks
with Emberpath and New Agent delivers as [above](#the-emberpath-client-key); its binding may be left out
or `provided`, never `none`. The credential guard skips that one field and no other. The answer is `202 {operationId}` for an
operation of kind `definition`, which New Agent's operation routes read, stream and resume:

| Step | What it does |
|---|---|
| `profile-create` … `hivemem-enroll` | As New Agent, with the definition's persona |
| `extensions-install` | Checks that every extension is still a reviewed archive retained on the node with the same integrity; extensions are installed per node through the package review, never from a definition |
| `config-save` | As New Agent with the bound alias, plus the execution limits, the artifact limit and `plugins` from the reviewed extensions |
| `skill-install` | Installs each skill as a pinned release (digest checked against the definition) and enables it |
| `service-restart` | Activates the agent |
| `ready-probe` | As New Agent, and the persona digest and skill receipts on the running agent must match the definition |

The start is audited as `ardent.agent.definition-install` with the definition's name and digest, and
an export as `ardent.agent.definition-export`.

## Lucent operator routes (studio 7)

[Lucent](https://github.com/HiveMagnus/Lucent) is an optional Ardent cognitive extension. When a profile
runs it, Magnus relays a fixed set of its management routes so the operator, or a linked service acting
for one, can read the agent's self-model and decide its safety reviews without shell access. Nothing
else under Ardent's `/api/v1/plugins/` is relayed: no other plugin, and no Lucent route outside these
lists (`projections/retry` stays on the profile CLI). Every route needs a node agent at `studio` level 7,
else 409 `AGENT_UPGRADE_REQUIRED`; a profile without Lucent answers 404.

Reads, `GET …/profiles/:name/plugins/lucent/<path>`, for ADMIN people and linked service identities
(the service's own token is enough):

| Path | Query | Lucent answer |
|---|---|---|
| `status` | | mode, active policy revision, generation, runs, studies, capabilities, scopes, pending review count |
| `runs/:id` | `after` (sequence) | the run's journal events after the cursor |
| `beliefs` | `owner`, `scope`, `model`, `status` (`proposed`, `testing`, `validated`, `refuted`, `retired`), `limit` (1–500) | the current head of each belief lineage |
| `beliefs/:revision` | | one belief revision, its lineage head and the whole lineage |
| `strategies` | | authored strategies with their screen verdict and experiment eligibility |
| `reviews` | `status` (`pending`, `approved`, `rejected`, `superseded`) | operator reviews with the strategy and screen record |
| `projections/:revision` | | the HiveMem projection of one revision |
| `discrepancies` | `owner`, `family`, `model`, `kind` (`high_confidence_error`, `repeated_failure`, `confidence_drift`, `mismatch_streak`), `limit` (1–500) | monitor discrepancies on ordinary tasks (Lucent 0.2.0) |
| `fidelity` | `limit` (1–500) | attention-fidelity summary and records: context selection, not neural attention (Lucent 0.2.0) |
| `study-requests` | | studies Lucent's scheduled reflection asked for (Lucent 0.2.0) |

Any other query parameter is dropped by the node agent; a value outside its pattern answers 400.

Actions, through `POST …/profiles/:name/action`. A linked service runs them only with the
delegated token of a person who is ADMIN (403 `ACTING_ADMIN_REQUIRED` otherwise):

| Action | Target | Body | Lucent route |
|---|---|---|---|
| `lucent-mode` | | `{"mode": "off" \| "observe" \| "advise" \| "automatic-within-policy"}` | `PUT /api/v1/plugins/lucent/mode` |
| `lucent-rollback` | | `{"revision"}`, the active policy revision | `POST /api/v1/plugins/lucent/rollback` |
| `lucent-review` | review ID | `{"decision": "approve" \| "reject", "note"?}` (note at most 1000 characters) | `POST /api/v1/plugins/lucent/reviews/:id` |
| `lucent-challenge` | | `{"task", "revision"}`: a completed challenge task and the belief revision it was supplied | `POST /api/v1/plugins/lucent/challenges` |
| `lucent-strategy` | | `{"text", "scope", "applicability"?, "hypothesis"?, "parent"?, "owner"?}` (text at most 4000 characters) | `POST /api/v1/plugins/lucent/strategies` |
| `lucent-feedback` | | `{"task", "correct", "note"?}`: the operator's verdict on a finished direct task (note at most 500 characters; Lucent 0.2.0) | `POST /api/v1/plugins/lucent/feedback` |

Lucent's 400, 404 and 409 come back with that status and Lucent's reason in `error.message`, for
example 409 `Review is already decided`, `Strategy revision is stale`, `Revision conflict` (the
active policy changed) or `Cognition is off`. Approving a review only lets that strategy revision
enter experiments; promotion still needs Lucent's study gate. `lucent-strategy` waits for Lucent's
safety screen, so the node agent allows Ardent 45 seconds for it. The audit records the mode, the
rolled-back revision, the review decision, the challenge task and revision, the feedback task and
verdict, or the strategy's scope, never a review or feedback note or a strategy's text.

## Service identity

A product that drives Ardent agents for people, without holding Ardent tokens or full ADMIN, uses an
Oathweave client-credentials token linked with role `ARDENT_SERVICE` and the permission
`magnus:ardent`. [The console API inventory](console-api.md#linked-service-identities) lists exactly
what it may call. In short:

- It may list profiles and installations, read profile status, skills, memory status, sessions,
  tasks, artifact manifests, development history and identity, open sessions, submit and cancel
  tasks, submit missions, pause and resume tasks, stream tasks, download artifacts and follow agent
  operations. With studio 4 it may also read task recovery and lineage, artifact renditions, v2
  manifests, imports and v2 content, and run `task-recovery` and `artifact-import`.
- It acts for a person only with that person's own token: it exchanges the token the person signed in
  to it with at Oathweave (RFC 8693 token exchange, audience `magnus`) and sends the result, the
  delegated token, as the bearer token. Oathweave signs the person and the acting client, Magnus maps
  the person through their own link and permissions as when they sign in, and the audit names that
  person with the service in its details
  ([how it is verified, and the Oathweave policy it needs](console-api.md#acting-for-a-person)). The
  `x-acting-subject` header it used before is no longer read.
- Previews and development notes need a linked person's delegated token, of any role, or answer
  403 `ACTING_SUBJECT_REQUIRED`.
- New Agent, resume, Enable HiveMem and Set Emberpath key need the delegated token of a person who is `ADMIN`.
- So do agent changes: `identity-save`, `skill-set`, `config-save` and `skill-install`, and reading `config` (as a
  person needs ADMIN to read it). With the service's own token, or for a person below ADMIN, they answer
  403 `ACTING_ADMIN_REQUIRED`.
- With its own token it has its own reach and nothing more, whatever a request says about a person.
- A service's `config-save` may change only the backend and model settings, `skills.enabled` and
  `artifacts.max_bytes` (`ARDENT_SERVICE_CONFIG_PATHS`); anything else answers 403
  `CONFIG_PATH_FORBIDDEN`. A stale revision answers 409 `CONFLICT`.

Applying a draft from a product such as an agent studio:

1. `GET …/profiles/:name/identity/soul` (and `identity/identity`) for each file's `revision`, and, with
   an ADMIN's delegated token, `GET …/profiles/:name/config` for the configuration `revision` and text.
2. `identity-save` with target `soul` or `identity` and `{text, revision}`; the answer carries the new
   identity revision.
3. `skill-set` with the skill name as target and `{enabled, revision}`, where `revision` is the
   configuration revision. Each answer's `revision` is the base for the next skill change.
4. `config-save` with `{text, revision}`: the configuration text from step 1 with only allowlisted
   values changed. It answers the new configuration revision.

Skill and configuration changes apply after the profile restarts (`activation_required`).

`@hivemagnus/magnus-contracts/ardent-service` publishes the routes (`ardentServiceRoutes`), request and
response schemas, `ARDENT_SERVICE_PERMISSION`, `ARDENT_DELEGATION_AUDIENCE`, `ARDENT_DELEGATION_PERMISSIONS`,
`ARDENT_SERVICE_ADMIN_ACTIONS` and `ARDENT_SERVICE_CONFIG_PATHS`.


### Reviewed extension packages on managed installations

Ardent 3.1 supports optional owner-bound workflow plugins. Profile policy, integrations
and secrets stay in the extension and profile configuration. Magnus does not grant a
plugin additional authority.

A managed runtime with plugins needs an `extension-bundle.json` beside its package
receipt. The explicit migration tool in Hive can create this bundle after compatibility
and recovery rehearsals. The bundle contains exact package names, versions, local
`extension-N.tgz` archives, their SHA-512 integrities and installed package tree digests.
The package receipt pins the manifest's SHA-256 as `extensionBundleSha256`. Keep the
manifest and archives owned by the service account, mode 0600, with no aliases or
hard links. Private extensions can remain private; registry publication is unnecessary.

Before replacement, Magnus verifies this bundle and requires every configured plugin
to belong to a retained package. It installs those same archives alongside the selected
Ardent package with dependency scripts disabled and strict runtime peers, checks the
full lock and audits production dependencies. A mismatch holds the existing runtime.
Profile binding files and journals remain in place. Normal installations without
plugins continue to use the regular package action.

Release order: an extension package that pins an exact `@hivemagnus/ardent` peer must be released
for the new Ardent **before** Magnus moves its Ardent pin. Otherwise the strict-peer reinstall fails
and the upgrade holds the current runtime. So for every Ardent release, release those extension
packages right after it and before the Magnus release that pins it.

### Signed reviewed-extension list

The reviewed Lucent releases compiled into the node agent (`reviewedLucent` and
`previouslyReviewedLucent` in `packages/agent/src/executors/ardent-extensions.ts`) are a floor. A
list signed by the Hive suite publisher can add reviewed releases without a new Magnus release.

| Item | Contract |
| --- | --- |
| Directory | `<agent install dir>/reviewed-extensions/` (default `/opt/magnus-agent/reviewed-extensions`): owned by root, mode 0755, not a symbolic link or reached through one. Only `magnus-agent reviewed-extensions install` writes it |
| `active` | The one symbolic link, owned by root: the name of the generation in use, a direct child `list-<version>-<16 hex>` |
| `list-<version>-<16 hex>/` | One generation: owned by root, mode 0755, never changed once written. It holds the two files below |
| `reviewed-extensions.json` | `{"schema":1,"version":<positive integer>,"issued":"<ISO-8601 UTC>","entries":[{"name":"@hivemagnus/lucent","version":"X.Y.Z","core":"<Ardent X.Y.Z>","integrity":"sha512-…","packageTreeSha256":"<64 hex>"}]}`, at most 64 entries and 64 KiB; owned by root, mode 0644, one link |
| `reviewed-extensions.json.sig` | The raw 64-byte Ed25519 signature over the exact file bytes (`openssl pkeyutl -sign -inkey KEY -rawin -in reviewed-extensions.json -out reviewed-extensions.json.sig`); owned by root, mode 0644 |
| Keys | The publisher public keys pinned in `packages/agent/src/executors/reviewed-extensions.ts` (`REVIEWED_EXTENSION_PUBLISHER_KEYS`) |
| Names | Only `@hivemagnus/lucent` |

The agent verifies the list on every read: it resolves `active` once, reads both files from that one
generation and checks the signature, schema, allowed names, ownership, modes and links. The **effective reviewed set** is the compiled pins plus the verified entries. A list can only
add releases: it cannot remove a compiled pin, and an entry that gives a compiled release
(name and version) other digests refuses the whole list, as does a repeated entry. A missing or bad
signature, an unknown key, schema or name, or a wrong owner or mode also refuses the whole list; the
agent then uses the compiled pins alone and reports why.

The **current reviewed release** for an Ardent core is the effective entry with that `core` and the
highest version. Installing the staged Ardent package adds it to the extension bundle, or replaces an
earlier reviewed Lucent archive (any effective entry) in its own slot. A Lucent archive outside the
effective set still stops the upgrade for review, and a reviewed archive newer than the current
release for the target core is never downgraded. A stopped profile is idle-safe for native snapshots
when its retained Lucent matches an effective entry for its installed core.

```bash
sudo magnus-agent reviewed-extensions install --file reviewed-extensions.json \
  --signature reviewed-extensions.json.sig [--allow-rollback]
magnus-agent reviewed-extensions status --json
```

`install` (root only; the Hive suite runs it as root from its host helper) verifies the list before
writing anything and refuses a lower `version` than the installed one, or different content under the
same version, unless `--allow-rollback`. It writes the list into a new generation directory, then
replaces `active` with a freshly created link in a single rename, so a reader always sees either the
previous list or the new one, never no list or a mixed pair. An install interrupted at any point leaves
the previous list active; readers ignore its `.tmp-*` leftovers, and the next install removes them and
keeps only the active and the previous generation. `status` prints the signed list's state and the effective set; it exits
2 when the installed list is refused. Use `--env-file` or `AGENT_INSTALL_DIR` for an agent installed
elsewhere.

The agent's Ardent installation state (`GET /api/v1/ardent/state` on the node agent, and the Ardent installations the server reports)
reports it as `reviewedExtensions`: `signed` (`state` absent, verified or refused, `directory`,
`version`, `issued`, `keyFingerprint` as `sha256:<hex of the DER public key>`, `added`, `problem`) and
`effective` (each `name`, `version`, `core`, `integrity`, `packageTreeSha256` and `source`, compiled or
signed). Rolling back to an older suite or list keeps the compiled floor of the installed agent.
