# Upgrading Magnus

Magnus releases the server, the console, the agent and the shared contracts together, under one
version number. Same-major releases retain their documented mixed-version behavior; individual
capabilities can require matching server and agent versions. Releases follow [semver](https://semver.org/). Read the
[CHANGELOG](CHANGELOG.md) entry of each release you skip, in particular its **New environment
variables** and **Migration impact** sections.

The rules every upgrade path follows:

- **Never across a major version by itself.** `magnus upgrade`, the update notices, the agent
  upgrade action and the major image tags (such as `:4`) all stay on the current major. A new major needs
  `--allow-major` (or a new image tag) and its own notes; for agents, `--allow-major` also needs a
  server-signed authorization that each agent verifies.
- **Always back up before migrating.** Every path that migrates dumps PostgreSQL first and stops if
  the dump fails. The only exception is a dump you switch off yourself (`MAGNUS_AUTO_MIGRATE_BACKUP=false`).
- **Every automatic behaviour has a switch.** See [Turning automation off](#turning-automation-off).
- **Slow and one-way migrations ask first.** Each release lists the impact of its migrations (`fast`,
  `slow` or `one-way`). Upgrades print slow and one-way migrations and wait for confirmation
  (`--yes`). Startup auto-migrate refuses them unless `MAGNUS_AUTO_MIGRATE_ALLOW_SLOW=true` is set.

## 4.4.1

Upgrade from 4.0.0 or later. There are no new settings or database migrations. Administrators can
unenroll a retired node after its resource enrollment and work have settled.

## 4.4.0

Upgrade from 4.0.0 or later. There are no new settings or database migrations. Managed task variations and isolated evaluations require a node with the updated Ardent runtime. Existing tasks continue to use their original evidence.

## Version 4.3.3

An image rebuild: the server, fleet gateway, console and container agent images carry OpenSSL
4.0.4 (CVE-2026-107494, CVE-2026-124709). No behaviour change, database migration or environment
change.

## Version 4.3.2

An agent patch. The offline historical mutation controller (`historical-mutation-cli`) reads the
installed `.env` before the modules that depend on it, so it no longer needs `HOST_FQDN` exported
on a host whose short name differs from its FQDN, and it honours a
`MAGNUS_AGENT_REVIEWED_HISTORICAL_RECORDS` path set there. No database migration or environment
change is required.

## Version 4.3.1

A server and agent patch for resource enrollment. With no console participant
(`RESOURCE_ENROLLMENT_DASHBOARD_PARTICIPANT=absent`), a node whose console work is all settled can now
complete its drain; reserved, running or unknown console work still refuses
(`dashboard-work-unsettled`). The agent's scheduler discovery binds timers that run executables up
to 256 MiB and recognizes the Raspberry Pi OS zram writeback service, so these no longer leave a
node's scheduler proof pending. Known scheduler sources keep their identity. No database migration
or environment change is required.

## Version 4.3.0

Managed nodes install Ardent 3.8.4 and New Agent's reviewed Lucent is 0.3.0. Stop running managed
Ardent profiles before **Install package**; profiles with Lucent 0.2.2 get Lucent 0.3.0 in place. A
node agent can now also read a signed reviewed-extension list (`magnus-agent reviewed-extensions
install`), which only adds reviewed Lucent releases to the compiled pins. No database migration or
environment change is required.

## Version 4.2.3

Managed nodes install Ardent 3.8.3. Upgrade there before installing Lucent 0.2 profiles, or from
Ardent 3.8.1/3.8.2 with Lucent 0.2: those profiles cannot be backed up natively until Ardent 3.8.3
is installed. Stop running managed Ardent profiles before **Install package**. No database migration
or environment change is required.

## Version 4.2.2

Managed nodes install Ardent 3.8.2. Stop running managed Ardent profiles before **Install package**,
as for earlier Ardent upgrades. No database migration or environment change is required.

## Version 4.2.1

New Agent installs the reviewed Lucent 0.2.2. Profiles that already carry the reviewed Lucent 0.2.0
or 0.1.0 have that archive replaced in place on their next managed Ardent install. No database
migration or environment change is required.

## Version 4.2.0

Managed nodes install Ardent 3.8.1 and New Agent offers the reviewed Lucent 0.2.0. An Ardent
upgrade on a profile that already carries the reviewed Lucent 0.1.0 replaces that archive in place;
any other Lucent archive still stops the upgrade for review. Upgrade the node agents to 4.2.0 to get
studio level 7, which the Cognitive Lab's Lucent operator routes need; older agents keep working
without them. Restart the server and console after upgrading. No database migration or environment
change is required.

## Version 4.1.2

New Agent uses full managed enrollment when the node already has it. Ardent-only nodes
continue to use their separately reviewed scope. Restart the server and console after
upgrading. No database migration or environment change is required.

## Version 4.1.1

Use the 4.1.1 node agent for native backups with Lucent. An interrupted or uncertain task can hold service resumption. Inspect the native journal before maintenance. No database migration is required.

## Version 4.1.0

Upgrade from 4.0.0. This release adds Lucent provisioning with no database migration or new environment settings. Upgrade the node agent and stage Ardent 3.7.0 before using the Fleet package-install action. Quiesce profiles before replacing the shared runtime, then restart the profiles that were running. The installer checks the Lucent archive and installed tree against their reviewed digests. A conflicting existing Lucent installation requires operator review. Select **Enable Lucent** in New Agent to enable it for an individual profile.

## Version 4.0.0: Magnus 4

Magnus 4 removes what 3.x announced: the console's legacy control-node credential key, the
server's external IAM mode and the console's embedded Emberpath admin proxy. There is no migration
and no new required setting. Ardent stays 3.6.0.

### Operator path from 3.7.0

Upgrade from **3.7.0 only**. The release manifest sets `minUpgradeFrom` to 3.7.0, so `magnus
upgrade` from an earlier release refuses and names 3.7.0 as the step to take first. Before the
upgrade:

1. On 3.7.0, with the console stopped and as the account it runs as, make
   `magnus-ui credentials --check` pass against the real state file (`--reencrypt` first if it
   names legacy values; see [the 3.7.0 operator path](#operator-path-to-400)).
2. If the server runs in external IAM mode, move it to Oathweave mode and remove `IAM_CORE_URL`,
   `IAM_TOKEN_ISSUER` and `IAM_TOKEN_AUDIENCE` ([below](#external-iam-mode-removed)).
3. Remove `HIVE_ROUTER_ADMIN_URL` and `HIVE_ROUTER_CA_PATH` from the console's environment.

Then upgrade the node agents first, then the server and console. Both cross a major version, so
both need `--allow-major`:

```bash
magnus-server agents upgrade --to 4.0.0 --allow-major     # agents (node keys bound, see docs/NODE_CREDENTIALS.md)
magnus upgrade --to 4.0.0 --allow-major                   # server and console
```

Compose installs pin a major image tag: after the same preparation, set `MAGNUS_VERSION=4` (or
`4.0.0`) in `docker/.env`, then `pull` and `up -d`; `docker/compose.yml` now defaults to `4`.

`magnus upgrade` prints the removed settings it knows of, and checks 4.0.0 against your environment
before it touches anything: with `IAM_CORE_URL` still set it stops with `4.0.0 failed its checks;
nothing changed and 3.7.0 is still serving`. If the console does not come up healthy (a legacy
credential left), the upgrade switches back to 3.7.0. Fix the cause and run it again.

### The console reads control-node credentials only with CONTROL_NODE_CREDENTIAL_KEY

The standalone console no longer decrypts control-node credentials with the old key derived from
`JWT_SECRET` (or `SESSION_SECRET`), and refuses to start while any value under it remains in
`.magnus/control-nodes.json`:

```text
magnus-ui: refusing to start: 1 control-node credential(s) are still encrypted under the legacy JWT_SECRET-derived key, …
```

Move to 4.0.0 only from 3.7.0, the bridge release, after its `magnus-ui credentials --check`
passed against the real console state: with the console stopped and as the account it runs as,
`--check`, `--reencrypt`, then `--check` again (the [3.7.0 notes](#version-370-the-bridge-to-magnus-4)
have the whole path). 3.6.0 has no such check, and 4.0.0 cannot re-encrypt legacy values. The same
check works with 4.0.0 too:

```bash
sudo -u magnus magnus-ui credentials --check --env-file /etc/magnus-ui/magnus-ui.env --data-dir /var/lib/magnus-ui
```

It decrypts every stored credential under `CONTROL_NODE_CREDENTIAL_KEY` and exits 0 only when all
of them open; otherwise it exits 1 and names each entry and field that does not (legacy, not
encrypted, an `enc2:` value the key does not open, or a retired field). Exit 3 means there is no
state file at that path (nothing was ever saved there, or `--data-dir` is wrong). Legacy values need
the 3.x console's `--reencrypt` (or a 3.x start), or the control nodes removed and re-added. If `magnus upgrade` reaches 4.0.0 with values left, the console fails its health check and
the upgrade switches back to the 3.x release, which still reads them. After the upgrade `JWT_SECRET` is no longer needed in the
console's environment; the server still uses its own `JWT_SECRET`. The re-encryption tool
`apps/dashboard/scripts/migrate-control-node-credentials.mjs` also refuses legacy values now.

### External IAM mode removed

The external IAM mode deprecated in 3.6.0 is gone. A server with `IAM_CORE_URL` set refuses to
start:

```text
IAM_CORE_URL (external IAM token verification) was removed in Magnus 4.0.0; configure Oathweave mode …
```

Before upgrading, move to Oathweave mode: set `OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL`,
`OATHWEAVE_USERINFO_URL` and `MAGNUS_OATHWEAVE_IDENTITIES_JSON` (one exact issuer and subject link
per person; see [the console API](docs/console-api.md#authentication)), then remove `IAM_CORE_URL`,
`IAM_TOKEN_ISSUER` and `IAM_TOKEN_AUDIENCE`. Set a dedicated `JWT_SECRET` (32+ characters) if the
server ran without one: it is now always required for local user tokens. Local logins keep working
throughout. `x-api-secret` and service credentials are unchanged.

**Named OIDC sign-in to the standalone console** (`HIVE_OAUTH_*`) depends on this too: the console
sends each named user's own access token to the Control API, which the external IAM mode used to
verify. Move the server to Oathweave mode with an identity link for each of those users, have the
provider issue their tokens for the audience `magnus`, and set `HIVE_OAUTH_API_AUDIENCE=magnus` on
the console. Otherwise named users can sign in to the console but every API call they make is
refused. `magnus-ui check` warns while `HIVE_OAUTH_API_AUDIENCE` is anything else.

### Embedded router admin proxy removed

The standalone console no longer serves `/api/hive-router/dashboard`, the embedded admin UI of
older Emberpath (formerly Hive Router) releases; current Emberpath has none. `HIVE_ROUTER_ADMIN_URL`
and `HIVE_ROUTER_CA_PATH` are gone with it: remove them from the console's environment.
`magnus-ui check` warns while either is still set. Use Emberpath's own tools to administer it.
Model routing for managed Hermes Agents (`MAGNUS_ROUTER_URL` and its `HIVE_ROUTER_*` aliases on the
server) is unchanged, and so is the embedded Hermes dashboard. Its proxy is now bounded: a frame
request body over `DASHBOARD_PROXY_BODY_LIMIT_BYTES` gets 413, a dashboard response over 16 MiB 502,
and a WebSocket message over 16 MiB closes the socket (1009).

### Dump and history retention

Dump pruning (`magnus upgrade`, startup auto-migrate, `magnus-server backup`) now also keeps every
dump younger than seven days and always the newest good one, so `backups/` can briefly hold more
than five dumps after several upgrades in a week. Set `keepBackupDays` in `magnus-project.json` (or
`MAGNUS_BACKUP_KEEP_DAYS` for the server) to `0` for the previous count-only rule.
`magnus backups prune --dry-run` shows what would go ([pruning dumps](#pruning-dumps)). With
`MAGNUS_HISTORY_RETENTION_DAYS` set, the first daily run after the upgrade also deletes old finished
file pushes, rollouts, remediation executions, deploy and Hermes operation jobs, and superseded
drift scans, Ardent agent operations and Hermes registry receipts; check `GET /api/v1/ops/retention`
before upgrading if you rely on that history. The audit log is still kept forever unless you set the
new `MAGNUS_AUDIT_RETENTION_DAYS` (at least 90).

### Rolling back to 3.7.0

`magnus rollback` (or reinstalling 3.7.0) after 4.0.0 needs nothing restored: there is no migration,
and 3.7.0 reads the control-node credentials 4.0.0 reads, under the same
`CONTROL_NODE_CREDENTIAL_KEY`. Keep that key unchanged. 3.7.0 accepts the 4.0.0 environment as it
is; put `IAM_CORE_URL` or `HIVE_ROUTER_ADMIN_URL` back only if you want those 3.x features again.
The agent upgrade action never downgrades (`DOWNGRADE`): agents already on 4.0.0 stay there
unless reinstalled at 3.7.0 on the node, so roll back before upgrading the agents when you can.

## Version 3.7.0: the bridge to Magnus 4

3.7.0 is the last stop before 4.0.0, and the only way there for a standalone console (`magnus-ui`)
that has saved control nodes. Magnus 4 reads control-node credentials only under
`CONTROL_NODE_CREDENTIAL_KEY` and refuses to start while any is still under the legacy key derived
from `JWT_SECRET` (or `SESSION_SECRET`). 3.6.0 cannot tell you whether any are left, and 4.0.0 can no
longer migrate them. (3.6.0 does rewrite legacy values under the new key the first time it reads
its control nodes, without a backup and without saying so, so a 3.6.0 install may already be clean;
only the check below tells.) Upgrade the node agents first, then the server and console, as for any 3.x
release. Ardent stays 3.6.0, and there is no setting or migration change.

### Operator path to 4.0.0

Run each `magnus-ui credentials` command as the account the console runs as (the `--service-user`
of a system project, `magnus` in the examples), with the console **stopped**, against the real state
file: `--data-dir` is the console's data directory (`ui-data/` in a managed project; the unit's
`--data-dir`), and `--env-file` its environment file, which holds `CONTROL_NODE_CREDENTIAL_KEY` and
the `JWT_SECRET` or `SESSION_SECRET` the legacy values were saved under. In a system project in
`/opt/magnus`:

```bash
ui="/opt/magnus/current/node_modules/@hivemagnus/magnus-ui/bin/magnus-ui.mjs"
args="--env-file /opt/magnus/config/magnus-ui.env --data-dir /opt/magnus/ui-data"

magnus upgrade --to 3.7.0                       # 1. 3.6.0 -> 3.7.0 (agents first, as usual)
sudo systemctl stop magnus-ui                   #    console stopped from here on
sudo -u magnus node "$ui" credentials --check $args      # 2. names every value 4.0.0 cannot read
sudo -u magnus node "$ui" credentials --reencrypt $args  # 3. re-encrypt them (backs the file up first)
sudo -u magnus node "$ui" credentials --check $args      # 4. must print "check passed" and exit 0
sudo systemctl start magnus-ui
# 5. only now: magnus upgrade --allow-major (4.0.0)
```

(User projects: `systemctl --user stop magnus-ui`, and no `sudo -u`. Compose: stop `magnus-ui`, then
`$c run --rm --no-deps --entrypoint magnus-ui magnus-ui credentials --check`, and the same with
`--reencrypt`; the image already sets the data directory.)

- **`--check` is the gate**, not a start. It decrypts every stored credential with
  `CONTROL_NODE_CREDENTIAL_KEY` and exits 0 only when all of them open; it changes nothing. While one
  does not, it exits 1 and names each entry (index, id and name) and field: still under the legacy
  key (and whether the `JWT_SECRET`/`SESSION_SECRET` in that environment opens it), not encrypted, an
  `enc2:` value the key does not open, or a retired field still on disk. Exit 3 means there is no
  state file at that `--data-dir`: either the console never saved a control node there (nothing to
  migrate) or the path is wrong; find the unit's `--data-dir` before going on. A 3.7.0 console start
  is not proof: it re-encrypts at start, but when that fails it logs the reason, names
  `magnus-ui credentials --check` and starts anyway, as 3.x always did.
- After step 1 the restarted 3.7.0 console has usually already re-encrypted at start (it logs
  `re-encrypted control-node credentials … the previous file is kept at …`); step 2 then passes and
  step 3 has nothing to do. Run them anyway: only the check decides.
- **A legacy value the configured secrets do not open** (`--check` says so; `--reencrypt` refuses
  and changes nothing) needs the `JWT_SECRET` it was saved under in the console environment, or that
  control node removed and added again in the console. **An `enc2:` value the key does not open**
  means the `--env-file` (or an exported variable, which wins) has another
  `CONTROL_NODE_CREDENTIAL_KEY` than the console; with the right key, re-add that node.
- `--reencrypt` holds the console's state lock, refuses to rewrite a file another account owns (run
  as root, it first becomes the file's owner) and refuses a key that does not open the values
  already stored under it. Before writing, it copies the file byte for byte to
  `control-nodes.json.legacy-key-backup-<time>` (mode `0600`), verifies every new value by decrypting
  it, and replaces the file atomically: an interrupted run leaves either the old or the new file.
  Run it again until `--check` passes; a run killed between writing and renaming can leave a
  `.control-nodes.<pid>.<random>.tmp` file (mode `0600`, values encrypted under the new key) and an
  extra backup next to the state file, which you can delete once `--check` passes.

### Rolling back to 3.6.0 after the re-encryption

`magnus rollback` (or reinstalling 3.6.0) after step 3 is safe with the same
`CONTROL_NODE_CREDENTIAL_KEY`: 3.6.0 already reads values under that key, so it reads the
re-encrypted file as it is, and nothing needs restoring. Do not change or drop
`CONTROL_NODE_CREDENTIAL_KEY` for the rollback. To put the exact pre-migration file back instead (for
example to retry with another key), stop the console and, as the console account, copy the backup
over the state file keeping mode `0600`:

```bash
sudo -u magnus install -m 600 /opt/magnus/ui-data/.magnus/control-nodes.json.legacy-key-backup-<time> \
  /opt/magnus/ui-data/.magnus/control-nodes.json
```

3.6.0 reads that file too, and re-encrypts it itself (without a backup) the first time it reads its
control nodes. Control nodes added or changed after the re-encryption are not in the backup. Keep
`JWT_SECRET` in the console environment until a 4.0.0 console has read its control nodes, and delete
the backup only then.

### Refused commands and non-Ardent reconciliation

A supervised agent (`MAGNUS_EXECUTION_SUPERVISOR_ENABLED=true`, which a full-node install sets) now
refuses a command outside the command completion registry with 409 `UNREGISTERED_COMMAND` before
anything starts, and the server settles that refusal as `not-dispatched`. Earlier agents ran such a
command in a transient unit and then held its outcome as `unknown`, which blocks Ardent actions and
the activation quiescence check on that node until it is settled. The upgrade does not settle those
leases. For each one, once you have checked what the command did:

```bash
curl -fsS -X POST "https://magnus.example.com/api/v1/commands/<commandId>/reconcile-resource" \
  -H "authorization: Bearer <ADMIN token>" -H 'content-type: application/json' \
  -d '{"disposition":"no_effect_verified","reason":"Read-only probe the agent refused; nothing changed."}'
```

or use **Reconcile** on the Ardent installations page, which lists every held owner of a node. Use
`effects_verified` when the command changed something. The server signs the decision only when the
agent's own receipt is `unknown`; a recorded result or a signed proof that it never ran settles the
lease first. Every attempt is audited as `command.resource_reconcile`.

Units such a command left loaded (`systemctl list-units 'magnus-exec-*'`, active and exited) can
hold a later enrollment drain at `DRAIN_EVIDENCE_UNAVAILABLE supervisor-unverified` after a
reinstall. Stop them as root once their commands are settled: `systemctl stop <unit>`, and
`systemctl reset-failed <unit>` if one is left failed.

### Console: sandboxed embedded dashboards

The console now serves the Hermes dashboard and the router admin UI sandboxed in an opaque origin,
authorized by a short-lived frame grant instead of the console cookie, renewed by the console frame
([design note](docs/HERMES_DASHBOARD_HIVEXUI.md)). Nothing to configure. Reconnect any Hermes frame
or tab that was open across the upgrade. Dashboard preferences stored in the browser (theme,
language) now last only until the frame reloads. Scripts or bookmarks that called a console `/api`
route from another site with the browser's cookies now get 403 `cross_site_request_refused`. An open
Hermes terminal (PTY) now closes within 30 seconds of signing out. Bookmarks of a dashboard's frame
URL (`…/_frame/<grant>/…`) stop working after 10 minutes; bookmark `/orchestra/web-gateway` instead.

### Legacy control-node credentials re-encrypted at console start

Nothing to do for most installs. The standalone console (`magnus-ui`) now re-encrypts, when it
starts, every saved control-node credential that is still encrypted under the old key derived from
`JWT_SECRET` (or `SESSION_SECRET`), using `CONTROL_NODE_CREDENTIAL_KEY` instead. It copies
`.magnus/control-nodes.json` to `control-nodes.json.legacy-key-backup-<time>` first and logs how
many values it changed; a file with nothing to change is left alone. Keep `JWT_SECRET` in the
console's environment until this has happened once.

Check an install, before or after the upgrade, as the account the console runs as:

```bash
sudo -u magnus magnus-ui credentials --check --env-file /etc/magnus-ui/magnus-ui.env --data-dir /var/lib/magnus-ui
```

It prints the file it checked and exits 0 only when every stored credential decrypts under
`CONTROL_NODE_CREDENTIAL_KEY`, 1 while one does not (each is named), and 3 when there is no state
file at that path (nothing saved, or a wrong `--data-dir`). Without `--check` it only counts the
values by key. `--reencrypt` re-encrypts them without a restart; it takes the console's state lock
and refuses a key that does not decrypt the values already stored. If the console logs that a value did not decrypt, set the `JWT_SECRET` it used when that
node was saved and start it again, or remove and re-add that control node. The next major release
reads only `CONTROL_NODE_CREDENTIAL_KEY` and refuses to start while legacy values remain, so follow
the [operator path](#operator-path-to-400) above before moving to it.

## Version 3.6.0: HiveCommon 0.11.1, trusted proxies and Hive IAM deprecation

If the server runs in Hive IAM mode (`IAM_CORE_URL`), make sure its access tokens carry a `jti`
claim and an `aud` that is exactly `IAM_TOKEN_AUDIENCE`; Oathweave's tokens already do. Hive IAM mode
is deprecated and is removed in 4.0.0: plan the move to Oathweave mode (`OATHWEAVE_ISSUER`). A server
behind a proxy that should rate-limit by the real client address can list that proxy in
`MAGNUS_TRUSTED_PROXIES`; unset keeps limiting by the socket peer. Nothing else needs action. The
[CHANGELOG](CHANGELOG.md) upgrade notes list every change. Ardent stays 3.6.0 and there is no
migration; from a release before 3.5.1, also follow the notes below.

## Version 3.5.1: Ardent 3.6.0

No Magnus code, setting or migration changes. Magnus pins Ardent 3.6.0, so node agents stage Ardent
3.6.0 for managed profiles; upgrade the node agents, then the server and console, then move profiles
to Ardent 3.6.0 when you choose (a 3.5.1 agent still manages Ardent 3.5.1 profiles). From Ardent 3.6.0
a profile's `GET /health/ready` answers `status: not_ready` with its 503 instead of `degraded`; status
codes are unchanged, and monitors that matched the word should match the status code. From 3.5.0
there is nothing else to do; from an earlier release, follow the 3.5.0 notes below.

## Version 3.5.0: Emberpath client keys for New Agent and one fast migration

Upgrade in this order: node agents, then the server and console, then HiveXUI. Ardent stays at
3.5.1, so managed Ardent profiles need nothing. New Agent, definition installs and Set Emberpath key
deliver an Emberpath alias model's client key through the node agent action `model-credential-set`,
which needs the 3.5.0 node agent (studio level 6; older agents get 409 `AGENT_UPGRADE_REQUIRED`).
For an Emberpath alias, clients must now send `emberpath_client_key` (400 `EMBERPATH_KEY_REQUIRED`
otherwise), and the server sends it only to an explicitly set `MAGNUS_ARDENT_EMBERPATH_URL`. HiveXUI's
key field ships in the HiveXUI release after 0.14.0. Repair alias agents an earlier Magnus created
with `POST /api/v1/ardent/installations/:nodeId/profiles/:name/model-credential` once their node agent
is on 3.5.0. The [CHANGELOG](CHANGELOG.md) upgrade notes list every change in detail.

One fast migration (`20261127120000_ardent_agent_operation_model_credential_kind`) widens the Ardent
operation kind check: `magnus upgrade` backs up and applies it, a Hive suite upgrade that manages
Magnus needs `--allow-migrations`, and it is safe under a 3.4.1 server after a downgrade.

## Version 3.4.1: 3.4.0 with container images

Same code as 3.4.0; 3.4.0 has no image tags, so container deployments use 3.4.1. From 3.4.0 there
is nothing to do; from an earlier release, follow the 3.4.0 notes below.

## Version 3.4.0: hardening, Ardent 3.5.1 and two fast migrations

Upgrade in this order: node agents, then the server and console, then managed Ardent profiles. A
3.4.0 server writes files only through an agent that advertises `restrictedFileWrite` 2 and refuses
older agents with 409 `AGENT_FILE_WRITE_UNSUPPORTED`; a 3.4.0 agent refuses system-path writes until
the server sends `adminWrite`, so finish the server soon after the agents. Ardent 3.4 and later need
the 3.4.0 node agent (it sends the management token with the `Bearer` scheme), so move profiles to a
newer Ardent only after their node agent.

Before upgrading the server, make sure `IAM_CORE_URL` (when set) uses HTTPS or names a loopback host,
and that Hive IAM issues tokens with `exp` and `iat` and a lifetime of at most 24 hours. Remove
`ALLOW_LEGACY_SESSION_SECRET`, `DASHBOARD_LOGIN_USERNAME` and `DASHBOARD_LOGIN_PASSWORD` from the
console environment (`SESSION_SECRET` is required), and set `DASHBOARD_TRUSTED_PROXIES` when the
console sits behind a reverse proxy. Backup pruning now deletes dumps beyond `MAGNUS_BACKUP_KEEP` /
`keepBackups`; copy old dumps you want elsewhere first. On each node, set `HERMES_USER` where Hermes
lives in another account's home, move shell syntax from command `args` into `command`, and re-run
`sudo magnus-agent install-service`. AI tools that need approval now pause in every chat path,
insights and scheduled operations; system-path file writes need ADMIN; alert rule node filters match
exactly or as a `*` glob. History retention, the server-side AI scheduler and the API-secret bypass
scope are opt-in. The [CHANGELOG](CHANGELOG.md) upgrade notes list every change in detail.

Two fast migrations (`20261126120000_remote_command_status_index`,
`20261126120100_remediation_execution_restrict`): `magnus upgrade` backs up and applies them, and a
Hive suite upgrade that manages Magnus needs `--allow-migrations`. Both are safe under a 3.3.x
server after a downgrade.

## Version 3.3.0: Ardent 3.2.0 runtime contracts

Release every extension package that pins an exact `@hivemagnus/ardent` peer for 3.2.0 first; a
managed upgrade reinstalls retained extensions with strict peers and holds the runtime when a peer
differs. Then upgrade the server and the node agents. Profiles keep running their installed Ardent
until a managed upgrade moves them to 3.2.0; until then the new recovery, lineage and artifact
transfer reads and actions answer 409 `unsupported_capability` for them, and everything else works
as before. Interrupted Ardent 3.2.0 tasks now resume after a restart by default (see the Ardent
changelog). Discovery and pinned skill releases are optional: set `MAGNUS_HIVE_REGISTRY_URL` and
`MAGNUS_HIVE_REGISTRY_TOKEN_FILE`, and `MAGNUS_ARDENT_HIVESKILLS_TARGET` with its token file, only if
you want them. No migrations.

## Version 3.2.1: production-only shrinkwraps

Nothing to do. The server and console shrinkwraps no longer list development tooling, so after
a native `npm install` of 3.2.1 the install's own lock has no `extraneous` entries under
`node_modules/@hivemagnus/magnus-server` or `node_modules/@hivemagnus/magnus-ui`, and
`npm audit --omit=dev` no longer reports findings in them. An exception an upgrade script made
for such findings with 3.2.0 can be dropped. The installed packages and versions are the same as
3.2.0.

## Version 3.2.0: shrinkwrapped server and console

The server and console packages carry an `npm-shrinkwrap.json`. An npm install of them now puts
their dependencies under `node_modules/@hivemagnus/magnus-server/node_modules` and
`node_modules/@hivemagnus/magnus-ui/node_modules` with the exact versions the release was tested
with, rather than hoisting freshly resolved versions to the top of the install. Commands and bin
paths are unchanged. An `overrides` entry an install added for 3.1.5 (`effect` under
`@prisma/config`) is no longer needed; it does no harm. After upgrading, an ADMIN can confirm the
result with `GET /api/v1/system/installation`: `resolution.differences` is empty when the install
matches the shipped lock. npm honours the lock only for installs from a registry: an install from
local tarballs (`magnus upgrade --source DIR`, `npm install ./x.tgz`) resolves the ranges again, and
the report then lists what differs.

## Version 3.1.6

A security patch. There are no database migrations, new settings or protocol changes, and the
browser contract is unchanged. The server and the standalone console now answer or close every
HTTP upgrade request. Before this release, an upgrade request could hold a socket open
indefinitely, and on the server a malformed `Host` header on an upgrade request stopped the
process. Upgrade the server and console promptly where untrusted clients can reach their ports.
Old Control API terminal clients still fail closed. The server no longer depends on `ws`. Agents
have no runtime change beyond `@hono/node-server` 2.1.11, but upgrade them to 3.1.6 to stay on the
server's version.

## Version 3.1.5

A security patch. There are no database migrations, new settings or protocol changes, and the
browser contract is unchanged. The `magnus-server` image moves `effect` (a dependency of Prisma's
config loader) to 3.22.1 (CVE-2026-121707); it is not reachable from network input, so upgrade
with the next routine window. Native npm installs keep the `effect` version Prisma pins unless the
install's `package.json` overrides it (see the [changelog](CHANGELOG.md)). Agents
have no runtime change, but upgrade them to 3.1.5 to stay on the server's version.

## Version 3.1.4

A security patch. There are no database migrations, new settings or protocol changes, and the
browser contract is unchanged. The server and the console move to `ws` 8.23.0
(GHSA-37g9-w4hg-h9qr). Upgrade the server and console promptly if `MAGNUS_HERMES_ENABLED=true`,
since the console's Hermes Agent WebSocket bridge is the reachable path; otherwise upgrade with the
next routine window. Agents have no runtime change, but upgrade them to 3.1.4 to stay on the
server's version.

## Version 3.1.3

There are no database migrations, new settings or protocol changes, and the browser contract is
unchanged. Magnus now pins `@hivemagnus/ardent` 3.1.4; upgrade the node agents to 3.1.3 to stage it
for managed Ardent installations. The server no longer reads or validates
`SECURITY_FUSION_RECEIPT_SIGNING_KEY`. A server whose `.env` still sets it, or any other retired
Security Fusion local-mode setting, starts normally and ignores the value; you can delete these
lines whenever convenient:

- `SECURITY_FUSION_RECEIPT_SIGNING_KEY`
- `SECURITY_FUSION_EVIDENCE_DIR`
- `SECURITY_FUSION_CONTAINMENT_COMMAND`
- `SECURITY_FUSION_MATTERMOST_URL`
- `SECURITY_FUSION_MATTERMOST_BOT_TOKEN`
- `SECURITY_FUSION_MATTERMOST_CHANNEL_ID`

`SECURITY_FUSION_MODE=local` is still refused at startup (see
[the Cindertrace migration](docs/CINDERTRACE_MIGRATION.md)).

## Version 3.1.2

There are no database migrations, new settings or protocol changes, and the browser contract is
unchanged. `magnus-server env-schema` no longer lists the retired Security Fusion local-mode
settings (`SECURITY_FUSION_RECEIPT_SIGNING_KEY`, `SECURITY_FUSION_EVIDENCE_DIR`,
`SECURITY_FUSION_CONTAINMENT_COMMAND` and `SECURITY_FUSION_MATTERMOST_*`); `SECURITY_FUSION_MODE=local`
is still refused at startup (see [the Cindertrace migration](docs/CINDERTRACE_MIGRATION.md)).
`docker/compose.yml` now defaults `MAGNUS_VERSION` to `3`; a Compose `.env` that sets it is
unaffected.

## Version 3.1.1

There are no database migrations or new settings. Upgrade both the server and node agent to 3.1.1
to use the **magnus status** quick action with registered, supervised completion evidence. A node
with a different completion registry is refused before dispatch; there is no unverified fallback.
Previously issued uptime receipts retain their original completion authority.

Unsupported quick commands now return `QUICK_COMMAND_UNAVAILABLE` before registering work or
executing anything. An uncertain command from an older release still requires independently
reviewed [signed reconciliation](docs/COMMAND_RECEIPTS.md#reconciling-an-uncertain-command).
The upgrade never replays it or relabels its old evidence as a newly registered diagnostic.

## Managed install (`magnus init`)

A project created with `npx @hivemagnus/magnus init` upgrades with one command on the server host:

```bash
magnus upgrade --dry-run      # what would change: releases, notes, new settings, migrations
magnus upgrade                # newest release of the current major
magnus upgrade --to 4.0.0     # a specific release
```

`magnus-server upgrade` does the same; it finds the project from its own install path, or from
`MAGNUS_PROJECT_DIR`. A system-wide project (`init --system`) needs `sudo`.

Each upgrade goes through these steps:

1. Takes the project lock, then resolves the target release from the npm registry (or from
   `--source DIR` with packed tarballs, for offline hosts). Without `--to` it never picks a
   deprecated release or one newer than the registry's `latest` tag. The registry is `--registry`,
   then `MAGNUS_UPDATE_REGISTRY`, then the one npm is configured with (`.npmrc`). With
   `HTTPS_PROXY` set, magnus runs Node.js with `NODE_USE_ENV_PROXY=1` so the proxy is used.
2. Refuses a downgrade (use `rollback`) and a major-version change (unless `--allow-major`). A
   release that needs a stepping stone (`minUpgradeFrom`) names the `--to` version to take first.
3. Checks the Node.js **the services run** (recorded in the project, from the unit's `ExecStart`)
   against the release's `engines`. `--node /path/to/node` switches it and rewrites the units.
4. Checks that your env files set every new required setting. Missing secrets can be generated with
   `--generate-secrets`; anything else must be added by hand first.
5. Checks the prerequisites before it changes anything: free disk space for the install and the
   dump, the systemd session bus (user units), and with `--dry-run` also `pg_dump` and npm.
6. Installs the release into `versions/<X.Y.Z>` with the npm that belongs to the services' Node.js,
   allowing the install scripts the release's manifest lists. The running version keeps serving.
7. Runs the new version's `magnus-server check` and a start-up test (`--version`, native modules)
   **before** the database is touched. A failing or crashing check stops the upgrade here.
8. If the database has pending migrations, dumps it into `backups/` with `pg_dump -Fc`, checks the
   dump with `pg_restore --list`, and migrates. Old dumps are pruned (see
   [pruning dumps](#pruning-dumps)): the newest five (`keepBackups` in `magnus-project.json`) and
   every dump younger than seven days (`keepBackupDays`) stay, and so do the newest good dump and the
   dump this upgrade's rollback restores.
9. Switches `./current`, restarts the services and waits until the new version answers health
   checks and reports itself as running. Health checks verify the certificate in each component's
   `TLS_CERT_PATH`; on an address of this machine, a missing or non-matching certificate does not
   fail them.
10. If the new version is not healthy in time (`--health-timeout`, default 180 s), or the restart
    fails, it switches `./current` back, restarts the previous version and prints the restore
    command for the dump. When the upgrade applied a **one-way** migration, the previous version is
    not started (it cannot run on that schema): restore the dump with `magnus restore`, which starts
    it afterwards, or pass `--force` to start it anyway.

From the backup on, `magnus-project.json` records the upgrade in progress. If the upgrade is killed
or the host goes down midway, the next `magnus upgrade` or `magnus rollback` says so:

```bash
magnus upgrade --resume       # finish the interrupted upgrade (runs the remaining steps again)
magnus rollback               # or go back to the version that served before it
```

Ctrl-C, a closed terminal (SIGHUP) or SIGTERM stop the upgrade at the next safe step. A running
migration always finishes first; after the switch, an interrupted upgrade switches back. Run long
upgrades in `tmux` or `screen` anyway.

A lock in `run/upgrade.lock` keeps two commands from running at once. A lock left by a process that
no longer runs (also after a reboot) is taken over by itself; `--break-lock` removes one by hand.

The previous version stays installed (the newest three are kept), so going back takes seconds:

```bash
magnus rollback               # switch back to the version before the last upgrade
magnus rollback --restore-db  # also restore the pre-upgrade dump (data written since is lost)
magnus status                 # installed and serving versions, history, available updates
```

Migrations within a major version only add to the schema, so the previous version normally runs
against the migrated database. Restore the dump only if it does not, or when a release marks a
migration `one-way`. `rollback` asks the previous version which applied migrations it does not know,
and refuses to start it over a one-way one unless you pass `--restore-db` (or `--force`).
`--restore-db` fails when there is no dump to restore, and when a restore fails the services start
again on the unchanged database.

### Restoring a dump

```bash
magnus restore ~/.magnus/backups/<file>.dump     # stops the services, restores, starts them again
```

The restore never mixes old and new tables: the live `public` schema is renamed aside, a new one
with the same owner and grants takes its place, `pg_restore --single-transaction` fills it, and the
old one is dropped only after the restore committed. If `pg_restore` fails, the original schema is
put back and the database is unchanged. Without a managed project, stop the server and run
`magnus-server restore <file> --env-file server.env`.

### Pruning dumps

Every upgrade prunes `backups/` after it succeeds. A dump stays when it is one of the newest
`keepBackups` (default 5), younger than `keepBackupDays` days (default 7; `0` turns the age rule
off), the newest good dump (non-empty, with its `.json` metadata, not marked unverified), or the dump
the last upgrade's rollback would restore. Everything else is deleted with its metadata. Change the
two numbers in `magnus-project.json`; the server's own startup and `magnus-server backup` dumps
follow the same rules through `MAGNUS_BACKUP_KEEP` and `MAGNUS_BACKUP_KEEP_DAYS`, which `magnus`
passes to it, and never delete the dump this project's rollback would restore. When `magnus` has the
server dump an external database during an upgrade, the server does not prune
(`MAGNUS_BACKUP_PRUNE=false`); `magnus` prunes once the upgrade succeeded.

```bash
magnus backups                          # list the dumps and why each one stays
magnus backups prune --dry-run          # what a prune would delete; deletes nothing
magnus backups prune                    # delete them (takes the upgrade lock)
magnus backups prune --keep 3 --keep-days 14 --json   # one-off numbers, machine-readable
```

Without a managed project: `magnus-server prune-backups --dry-run --env-file server.env`, then
without `--dry-run`. Copy dumps you want to keep longer somewhere else first.

### Adopting an existing npm install

If you installed `@hivemagnus/magnus-server` and `@hivemagnus/magnus-ui` by hand (1.0.x), turn the
install into a managed project once:

```bash
npx @hivemagnus/magnus adopt --server-env-file /etc/magnus/server.env --ui-env-file /etc/magnus/ui.env
```

Your env files stay where they are. `adopt` installs the same version under `versions/` and writes
new systemd units that point at `./current`, then prints how to switch from your old units. It
replaces your units itself only with `--install-units`. The first `magnus upgrade` adds
`MAGNUS_PROJECT_DIR` and `MAGNUS_RUNTIME_FILE` to the server env file (with a `.bak` of the old
one), so a server you start yourself (`--supervisor none`) reports which version is serving.

User units belong to the account that owns the project: run `magnus` as that account, not with
`sudo`. Without a login session (for example over `su`), enable lingering
(`loginctl enable-linger <account>`) and use `machinectl shell <account>@`. On macOS and other
systems without systemd, use `--supervisor none`.

## Manual npm install

Without a managed project, follow these steps in order:

1. Read the release notes. Add any new required settings to your env files.
2. Back up: `magnus-server backup --env-file server.env` (prints the dump file and the restore command,
   `magnus-server restore <file> --env-file server.env`, to run with the server stopped).
3. Install the exact versions together:
   `npm install -g @hivemagnus/magnus-server@X.Y.Z @hivemagnus/magnus-ui@X.Y.Z`
   (npm 12: pass the `--allow-scripts=...` list from the README).
4. Run `magnus-server migrate --env-file server.env`, then `magnus-server check --env-file server.env`.
5. Restart the server, then the console.

`magnus-server migrations` shows what is pending, and the impact of each migration, before you
migrate.

## Docker Compose

The images are published to GHCR with the tags `X.Y.Z`, `X.Y` and `X`. There is no `latest`. The
server image applies migrations at startup (`MAGNUS_AUTO_MIGRATE=true`) after dumping the database
into its backups volume.

```bash
docker compose pull && docker compose up -d
```

`MAGNUS_VERSION` in the Compose `.env` selects the tag:

- `4` follows every 4.x release.
- `4.0` takes patch releases only.
- `4.0.0` pins one release.

To go back, set the previous version and run `docker compose up -d`. If the newer version migrated
the database and the old one does not start, restore the dump from the backups volume with the
server and console stopped:

```bash
c="docker compose -f docker/compose.yml --env-file docker/.env"
$c stop magnus-ui magnus-server
$c run --rm --no-deps --entrypoint magnus-server magnus-server restore /var/lib/magnus/backups/<file>.dump --yes
$c up -d
```

`$c run --rm --no-deps --entrypoint sh magnus-server -c 'ls -l /var/lib/magnus/backups'` lists the
dumps. Startup auto-migrate keeps the newest five (`MAGNUS_BACKUP_KEEP`) and any younger than seven
days (`MAGNUS_BACKUP_KEEP_DAYS`), and a server that keeps
restarting reuses the dump of its last attempt instead of writing a new one each time. A database
with a migration that failed halfway is refused before any dump, with the way out.

### Automatic pulls

Upgrades through pulls are safe to automate as long as the tag stays on one major. Options:

- [Watchtower](https://containrrr.dev/watchtower/), limited to the Magnus containers. Keep
  `MAGNUS_VERSION` on a major tag such as `4`, never a tag that could cross majors:

  ```yaml
  services:
    watchtower:
      image: containrrr/watchtower
      command: --schedule "0 0 4 * * *" --cleanup --label-enable
      volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
  # and on magnus-server and magnus-ui:
  #   labels: ["com.centurylinklabs.watchtower.enable=true"]
  ```

- A scheduled job:
  `docker compose pull && docker compose up -d` from cron or a systemd timer.

Slow or one-way migrations still stop at startup until you set `MAGNUS_AUTO_MIGRATE_ALLOW_SLOW=true`
for that one upgrade, so an unattended pull never applies one by surprise. **That stop takes the
server down:** the new container exits at startup and restarts until you act, and the console waits
for it. Watch for it (the container's health status, or `docker compose ps`), then either allow the
migration for one start or set `MAGNUS_VERSION` back. A large database can take a while to dump
before the server listens; the server's health check allows ten minutes for startup.

Instances that share one database take turns: each waits up to `MAGNUS_AUTO_MIGRATE_LOCK_TIMEOUT`
seconds (default 600) for the one that migrates. Behind PgBouncer in transaction mode, the migrate
lock does not hold: set `MAGNUS_MIGRATE_DATABASE_URL` to a direct connection.

## Agents

A 1.x agent works with any 1.x server. Agents keep their version until you upgrade them; the server
shows the ones that run a different version than it ships with, both in the console and in its log.

### One-time setup per node

Self-upgrades need the versioned layout and the upgrade launcher. Run this once, as root, on every
node:

```bash
sudo /opt/magnus-agent/node_modules/.bin/magnus-agent install-service                 # root agent
sudo /opt/magnus-agent/node_modules/.bin/magnus-agent install-service --unprivileged  # magnus-agent account
```

It moves the install into `/opt/magnus-agent/versions/<X>`, links `./current`, installs
`launcher/launcher.mjs` and rewrites the systemd unit (the old unit is kept as `.pre-launcher`).
`--dry-run` prints the steps first.

For a root agent it also makes the install directory and everything in it root's and removes group
and other write access: a privileged agent runs as root from there, so no other account may own or
write any of it. Installs made before that rule belong to the account that installed them. Such a
node needs no manual step: the first start of an agent with the rule takes the tree for root itself
(it never follows a link, never leaves the directory, and never changes a directory above it), logs
`INSTALL DIRECTORY TAKEN FOR ROOT` and reports it to the Control API, which writes an
`agent.install_ownership_taken` audit event. From then on, tooling that installs or stages files
there as that account needs `sudo`. `magnus-agent check` shows the state of the directory, and
`MAGNUS_AGENT_INSTALL_OWNERSHIP=refuse` makes the agent stop with the fix instead.

### Upgrading

- From the console: open **Nodes**, then **Upgrade agents**. Agents that cannot upgrade now are
  greyed out with the reason: offline, not set up with `install-service`, self-upgrade switched off,
  already current, another major version, already reverted this version, a closed release admission
  fence, an incomplete resource enrollment (for example "resource enrollment stuck in draining
  since <date>"), unsettled participant work or command leases, or an agent whose local
  managed-enrollment marker the server does not share (see below).
- From the server host: `magnus-server agents upgrade [--to X.Y.Z] [--nodes a,b] [--canary NODE] [--max-failures N] [--dry-run]`.
- Across a major version (for example 2.10.x agents to 3.0.x), only from the server host and only
  when asked: `magnus-server agents upgrade --to 3.0.2 --allow-major` (`allowMajor` in
  `POST /api/v1/agents/upgrade`). The server signs a one-hour authorization for each node, which a
  2.10.3 or later agent with a bound node key verifies against the server key it pins. Agents
  2.10.0 to 2.10.2 take 2.10.3 first (`--to 2.10.3`, an ordinary patch). See
  [docs/NODE_CREDENTIALS.md](docs/NODE_CREDENTIALS.md#moving-agents-across-a-major-version).

Before anything is touched, the server asks every selected agent for a read-only preflight report
(`GET /api/v1/agent-upgrade/preflight`, 16 at a time with a short timeout): layout, launcher, writable
directories, free disk, npm, whether the running version is complete, ledger health, fence high-water,
enrollment marker and compatibility with the target's `engines`. It holds that against the admission
predicates, without taking a lease. A blocked node is left out with its reason, and the others go on. An
agent older than 1.1.8 has no such route; it shows as `preflight: unavailable`, which is not a failure, and
heartbeat data is used instead. See the full report without starting anything with **Check** in the
console, `POST /api/v1/agents/upgrade` with `dryRun`, `magnus-server agents upgrade --dry-run`, or
`magnus-server agents doctor [--nodes a,b]`.

One agent goes first as a canary. Once it confirms, the rest follow, a few at a time
(`MAGNUS_AGENT_UPGRADE_CONCURRENCY`). Each node is checked again right before it is asked; a node
that became ineligible is skipped with the reason.

**Only evidence about the release stops a run.** A problem of one node never does:

- An integrity or source failure stops at once, because every node gets the same artifact.
- On the canary, a release failure stops the run and no other node is touched. A node-level problem
  hands the canary role to the next node.
- Who goes first decides who can stop the wave. The queue is: agents on 1.1.8 or later, older agents with no lease
  history, then older agents with lease history, which cannot report their fence (`FENCE_UNREPORTED`). `canaryNodeId`
  still goes first.
- While no node has confirmed, canaries that answer ambiguously stop the run after
  `MAGNUS_AGENT_UPGRADE_MAX_FAILURES` of them (at least two), with the release reported as suspect but unproven. An
  agent older than 1.1.8 can only answer a failed install as `MANAGED_MUTATION_UNCERTAIN`, so this is the only signal
  such a fleet gives about a bad release. One such node hands off as usual. A `FENCE_UNREPORTED` node has another
  explanation for its answer, a stale fence, so it does not count while any other node may still confirm. Once only those
  are left it does, so the walk stays bounded; a fleet of nothing but stale old agents also stops there, and the message
  says so.
- A first canary whose reply was lost keeps its role through its whole watch, the trial window plus ten minutes, because
  it may still be staging and restarting. A canary that answered uncertain has finished with the request, and hands off
  after the window.
- A retry of a run that stopped on ambiguity leaves older agents out (`RETRY_HELD_SUSPECTED`), so it strands no further
  lease. After reading the agent log, and running `agents fence` where needed, retry with `acknowledgeSuspicion`
  (`--acknowledge-suspicion`, or the console's "Retry older agents too").
- After the canary, the run stops when release failures (a revert, a failed install or smoke test, a
  trial that never confirms) reach `MAGNUS_AGENT_UPGRADE_MAX_FAILURES` (default 2). Override it for
  one run with `maxFailures`, `--max-failures N` or the console's "Stop after" field.
- Node-level problems are recorded and the wave goes on. Refusals that clear by themselves (unreachable,
  busy, a lock timeout, `RESOURCE_BUSY`, a fence the server just repaired, a failed eligibility check) are tried
  again at the end of the wave, up to twice, with a new request each time, and only once the last request's lease has
  settled. A retry that cannot go ahead keeps the node's original code. Anything ambiguous or release-class is never
  retried automatically.
- From 1.1.8 the agent names the cause of a failed install, reading only npm's own first `npm error code` line, how the
  process ended, and the disk itself, never text a lifecycle script could write. A bad package or a failing script stays
  `SELF_UPGRADE_FAILED` (release); disk, access, network, certificate, registry auth and memory causes have node-level
  codes. A lifecycle script killed inside npm, or hanging inside npm, cannot be told apart and reads as the package and as
  `SELF_UPGRADE_TIMEOUT` respectively. An older agent reports them all as `SELF_UPGRADE_FAILED`.

Outcomes per node:

| State | Meaning | Run |
| --- | --- | --- |
| `confirmed` | The agent reported this request's version as confirmed after its trial | continues |
| `refused` | Nothing changed on the node: the server did not send the request, or the agent declined it | continues; a refused canary hands the role to the next node |
| `watching` | The reply was lost and the node's window passed: its batch slot is free, and its reports are still read | continues |
| `ambiguous` | The run stopped watching without learning the outcome; a later report is still recorded in the run | continues |
| `reverted` | The new version did not report in time and the agent switched back | counts towards the budget; stops on the canary |
| `failed` | A release problem: integrity, source, install, or a trial that never confirmed | counts towards the budget; integrity and source stop at once |
| `skipped` | Not reached, or ineligible at its turn | — |

The run ends as one of:

| Status | Meaning |
| --- | --- |
| `succeeded` | Every selected node is confirmed or has an expected reason, such as already being on the target or an operator's switch-off. A node that reverted this version or is still on trial is not finished |
| `partial` | Some nodes need attention, and nothing points at the release. Retry takes just those nodes |
| `failed` | Evidence about the release: a release failure, even when the wave went on below the budget. Or a suspicion, shown as such: nodes that all answered ambiguously, or all refused with the same code, with nothing confirmed. A code that names a node-level cause of its own, such as a full disk, never raises one |
| `stopped` | Someone stopped it |
| `interrupted` | The server running it went away |

`magnus-server agents upgrade` exits 0 for `succeeded`, 2 for `partial` and 1 otherwise. The summary lists
each node needing attention with a code, the cause and a specific remedy. A report that arrives later still
updates the run: a lost reply that finally confirms turns `partial` into `succeeded`.

- **Stop**: the console's Stop button, `POST /api/v1/agents/upgrade/runs/<id>/stop` or
  `magnus-server agents stop <id>` stops the run before its next batch. Ctrl-C in
  `magnus-server agents upgrade` does the same; a second Ctrl-C leaves at once.
- **Interrupted runs**: the server (or CLI) that runs an upgrade renews a lease on it. If it
  restarts or is killed, the run shows as `interrupted` within a few minutes, its asked nodes are
  settled from their last heartbeat report, and a new run can start. A report that arrives later
  for such a node is still recorded into the run.
- **Retry**: the console's Retry button, `POST /api/v1/agents/upgrade/runs/<id>/retry` or
  `magnus-server agents upgrade --retry <id>` starts a new run with the same version and integrity
  for the nodes that were not upgraded, including those the check held back. Nodes that reverted
  this version are only offered again with `allowRetryReverted` (`--retry-reverted`).
- Prerelease versions need `allowPrerelease` (`--allow-prerelease`). A target the registry does not
  have is shown as unverified.
- The server waits for each agent's own trial window (`MAGNUS_AGENT_UPGRADE_CONFIRM_SECONDS`, which
  1.1.3 agents report), two heartbeats and a restart margin, counted from the reply to the request, so
  staging time does not eat it.

If the reply to an upgrade request is lost, the server keeps watching: the agent's heartbeat report
for that request decides, and the node gives up its batch slot once its window has passed. When the node
confirms, the server reads the signed receipt of that request, which settles its command lease. If it never
reports, the lease (`agent-upgrade-<requestId>`) stays `unknown` until reconciled with signed evidence:
`POST /api/v1/commands/agent-upgrade-<requestId>/reconcile-resource` adopts the agent's signed receipt (see
docs/COMMAND_RESOURCE_LEASES.md).

**Upgrade readiness.** On a versioned, enabled agent, node pages and the node list also show whether a node could take an upgrade now,
all the time and not only when one starts: an enrollment stuck draining and for how long, a marker the
server does not share, a fence ahead of the server, an unresolved ledger, low disk, missing npm. A node that
has not been ready for 24 hours raises a notification (`node.upgrade_not_ready`), unless `MAGNUS_AGENT_UPGRADES=false`.
The readiness monitor keeps settling stuck leases either way.

### When an agent can't be upgraded

Every problem has a code. The console, the CLI and this table read the same catalogue
(`packages/contracts/src/upgrade-remedies.ts`). "Tried again" clears by itself in most cases; "ambiguous"
means the request may have run, so it is never repeated automatically.

<!-- upgrade-remedies:start -->
| Code | Kind | Cause | Remedy |
|---|---|---|---|
| `SELF_UPGRADE_INTEGRITY` | release, stops at once | The downloaded tarball does not match the pinned npm integrity. | Do not retry. Check the registry or MAGNUS_AGENT_UPGRADE_SOURCE_DIR, and the integrity passed to the run. |
| `SELF_UPGRADE_SOURCE` | release, stops at once | The tarball is missing from MAGNUS_AGENT_UPGRADE_SOURCE_DIR. | Copy the exact tarball to that directory on the nodes, then retry. |
| `SELF_UPGRADE_FAILED` | release | The package itself failed on the node: a bad tarball, an install error, missing provenance or a smoke test that failed or hung. An agent older than 1.1.8 also reports environment causes this way. | Read the detail and the agent log. If several nodes fail the same way, the release is at fault. |
| `SELF_UPGRADE_REVERTED` | release | The new version crashed or stayed silent during its trial, and the launcher switched back. | Read the reason on the node and in the agent log. To try again, retry with allowRetryReverted (--retry-reverted). |
| `CONFIRM_TIMEOUT` | release | The agent accepted the request, but the new version was not confirmed within its trial window. | Read the agent log on the node. A later report for this request is still recorded in the run. |
| `AGENT_SILENT` | release | The agent accepted the request and then stopped sending heartbeats. | Check the service on the node. The launcher switches back by itself if it is running. |
| `MUTATION_OUTCOME_UNKNOWN` | node, ambiguous | The request was sent and no usable answer came back. | The run keeps watching the node by request id. If it never reports, check the node, then reconcile the lease of the request (agent-upgrade-<requestId>). |
| `MANAGED_MUTATION_UNCERTAIN` | node, ambiguous | The agent cannot say whether a managed request ran. Any version answers this when a handler failed after it may have started; an agent older than 1.1.8 also answers it for every refusal, whatever the real cause. The command lease stays unknown and blocks later managed requests on this node. | Read the agent log for the real cause. If the agent holds a receipt for the command (agent-upgrade-<requestId>), settle it with signed evidence: POST /api/v1/commands/<id>/reconcile-resource. If it holds none, an agent older than 1.1.8 offers no way out: upgrade that agent by hand on the node, after which the readiness monitor or `magnus-server agents doctor --heal` can settle the lease. If the cause was a stale fence, first run `magnus-server agents fence NODE VALUE`, or the next request fails the same way. |
| `OUTCOME_UNKNOWN` | node, ambiguous | The agent ledger holds an unresolved receipt for this command. | Inspect the receipt and reconcile it with signed evidence (docs/COMMAND_RESOURCE_LEASES.md). |
| `RUN_INTERRUPTED` | node, ambiguous | The server stopped watching this node when the run was interrupted. | A later report is recorded in the run. If the node does not report, retry it. |
| `SELF_UPGRADE_ENV_NETWORK` | node, tried again | The node could not reach the registry while fetching the new version. | Check the path from the node to the registry, or use MAGNUS_AGENT_UPGRADE_SOURCE_DIR, then retry it. |
| `AGENT_UNREACHABLE` | node, tried again | The server could not open a connection to the agent. | Check that the agent is running and that its address and port in the inventory are correct. |
| `SELF_UPGRADE_BUSY` | node, tried again | The agent is already staging an upgrade or another process holds its upgrade lock. | Wait for it to finish, then retry the node. |
| `RESOURCE_BUSY` | node, tried again | Another command owns the single execution slot on the node. | Wait for the command to finish, then retry the node. |
| `RESOURCE_LEASE_CONFLICT` | node, tried again | The server holds another unsettled command lease for the node. | Wait for it to settle. If it stays `unknown`, run `magnus-server agents doctor --heal` or reconcile it. |
| `ENROLLMENT_AUTHORITY_UNAVAILABLE` | node, tried again | The agent could not reach the server to confirm its enrollment. | Check the path from the node to the server (CONTROL_API_URL, TLS trust). |
| `STALE_FENCE` | node, tried again | The agent holds a resource fence at least as high as the one the server sent, and refused without running anything. | The server repairs this by itself by moving its generation up, and tries the node again. Nothing to do unless the problem persists. |
| `LEASE_EXPIRED` | node, tried again | The command lease expired before the agent could start it; nothing ran. | Retry the node. If this repeats, compare the clocks of the node and the server. |
| `NOT_DISPATCHED` | node, tried again | The server did not send the request. | Read the detail, then retry the node. |
| `CHECK_FAILED` | node, tried again | The server could not check this node right before asking it, so it did not ask. | Read the detail, usually a database or Redis problem on the server, then retry the node. |
| `AGENT_SILENT_AFTER_LOST_REPLY` | node, ambiguous | The request may or may not have arrived, and the agent has stopped sending heartbeats. | Check the service on the node. A later report for this request is still recorded in the run. |
| `FENCE_UNREPORTED` | node | This agent is older than 1.1.8, has handled managed requests before, and cannot say what fence it holds. If that fence is ahead of the server, its request fails as MANAGED_MUTATION_UNCERTAIN and strands a lease. | Before the wave, read .magnus/command-receipts/fence-*.json on the node and run `magnus-server agents fence NODE VALUE`. Nothing to do if the fence is not ahead. |
| `LEDGER_MISSING` | node | The agent has no command ledger, so its "no receipt" proves nothing about a lease held for it. The ledger may have moved, or the install may have been rebuilt. | Check AGENT_INSTALL_DIR and restore .magnus/command-receipts if it moved; the lease then settles by itself. If it is gone, Magnus has no way to settle the lease: establish by hand what the command did, then change the lease row in the database yourself. |
| `LEDGER_NO_FENCE` | node | The agent ledger holds neither a fence nor this node's enrollment marker, so nothing shows it is the ledger this command would have used. | Check whether .magnus/command-receipts was replaced, and restore it if so; the lease then settles by itself. If it cannot be restored, Magnus has no way to settle the lease: establish by hand what the command did, then change the lease row in the database yourself. |
| `LEDGER_EVIDENCE_INCONSISTENT` | node | The agent ledger accepted this lease's fence, but holds no receipt, no claim and no record of a failed admission for it. Either a receipt was removed, or an admission failed on an agent build that kept no such record. | Inspect .magnus/command-receipts on the node and the agent log around the lease's time. Magnus has no way to settle the lease: establish by hand what the command did, then change the lease row in the database yourself. |
| `ENROLLMENT_MARKER_UNKNOWN` | node | The agent could not read its managed-enrollment marker, so a mismatch cannot be ruled out. | Check .magnus/command-receipts/managed-enrollment.json on the node: its mode, owner and content. |
| `SELF_UPGRADE_ENV_TLS` | node | npm would not trust the registry's certificate on this node: a wrong clock, an expired certificate or an intercepting proxy. | Check the clock on the node and its CA trust for the registry, then retry it. |
| `SELF_UPGRADE_ENV_AUTH` | node | The registry refused this node's request (401 or 403). | Check the npm credentials and registry settings on the node, or use MAGNUS_AGENT_UPGRADE_SOURCE_DIR, then retry it. |
| `SELF_UPGRADE_ENV_RESOURCE` | node | The node ran out of memory or file handles, npm was killed, or a file was busy. A killed npm is told apart by how the process ended; a lifecycle script killed inside npm still reads as a package fault. | Check the memory on the node and its kernel log, then retry it. |
| `RETRY_HELD_SUSPECTED` | node | The run this one retries stopped because older agents answered ambiguously with nothing confirmed. Each further attempt on an older agent can strand another lease, so this retry leaves them alone. | Read the agent log of the nodes that answered, and run `magnus-server agents fence NODE VALUE` where a fence is ahead. Then retry with acknowledgeSuspicion (--acknowledge-suspicion). |
| `SELF_UPGRADE_ENV_DISK` | node | The node ran out of disk space or quota, or hit an I/O error, while installing the new version. | Free disk space on the node, then retry it. |
| `SELF_UPGRADE_ENV_ACCESS` | node | The node refused a write while installing the new version. | Run `sudo magnus-agent install-service` again on the node, which repairs ownership, then retry it. |
| `RESOURCE_ENROLLMENT_REQUIRED` | node | Admission refused the request because the node's resource enrollment is not complete. | Complete the node's resource enrollment (docs/COMMAND_RESOURCE_LEASES.md). |
| `FENCE_OVERFLOW` | node | The agent reports a resource fence above the highest value the server will adopt. | Stop the agent, inspect .magnus/command-receipts/fence-*.json on the node, and repair that file by hand. The server does not change its generation. |
| `FENCE_INVALID` | node | The agent reports a resource fence that is not a decimal value for its own node. | Inspect .magnus/command-receipts/fence-*.json on the node. |
| `FENCE_AHEAD` | node | The agent holds a resource fence above the server generation, so managed requests would be refused. | Nothing to do for an upgrade run: it repairs this at its start. `magnus-server agents doctor --heal` repairs it now. |
| `IDEMPOTENCY_CONFLICT` | node | The agent already has a receipt for this command identifier with different input. | Retry the node, which uses a new identifier, and report the conflict if it repeats. |
| `LEDGER_UNAVAILABLE` | node | The agent could not read or write its command ledger. | Check ownership, mode 0700 and free space of .magnus/command-receipts on the node. |
| `LEDGER_UNRESOLVED` | node | The agent ledger holds a command with an unresolved outcome, which blocks every later managed request. | Reconcile that command with signed evidence (docs/COMMAND_RESOURCE_LEASES.md). |
| `LEASE_HELD` | node | A command lease on the node is reserved, running or unknown. | Wait for it to finish. On a 1.1.8 agent, a lease stuck `unknown` with no receipt is settled by the readiness monitor, a run, or `magnus-server agents doctor --heal`; one with a receipt needs signed reconciliation. On an older agent, see MANAGED_MUTATION_UNCERTAIN. |
| `WORK_HELD` | node | Participant work, such as a console terminal or SSH session, is still held on the node. | Finish or reconcile that work, then retry the node. |
| `UNMANAGED_MUTATION` | node | The agent is enrolled for managed requests and refused a request without a valid claim. | Complete the node's resource enrollment on the server (docs/COMMAND_RESOURCE_LEASES.md), or upgrade the agent by hand. |
| `RESOURCE_CLAIM_INVALID` | node | The server would not confirm the agent's claim for this request. | Check the enrollment and inventory host name of the node, then retry. |
| `RESOURCE_TARGET_INVALID` | node | Admission refused the node: its inventory address changed or its health is not fresh. | Wait for a fresh heartbeat, or repair the inventory address. |
| `ADMISSION_FENCE_CLOSED` | node | A server release closed admission to this node. | Release the admission fence (POST /api/v1/resource-leases/admission/<nodeId>/release). |
| `ENROLLMENT_MISSING` | node | Resource leases apply to this node but it is not enrolled. | Enroll the node (docs/COMMAND_RESOURCE_LEASES.md). |
| `ENROLLMENT_DRAINING` | node | The node's resource enrollment is stuck in draining. | Finish the drain: POST /api/v1/resource-leases/enrollment/<nodeId>/complete. |
| `ENROLLMENT_HOST_MISMATCH` | node | The enrollment names another host than the inventory. | Correct the host name of the node in the inventory. |
| `ENROLLMENT_INCOMPLETE` | node | The node's resource enrollment is not complete. | Enroll the node (docs/COMMAND_RESOURCE_LEASES.md). |
| `ENROLLMENT_MARKER_MISMATCH` | node | The agent holds a local managed-enrollment marker the server does not share. | Complete the node's resource enrollment on the server (docs/COMMAND_RESOURCE_LEASES.md), or upgrade the agent by hand. |
| `NODE_OFFLINE` | node, tried again | The node is offline or has no recent heartbeat. | Bring the agent back, then retry the node. |
| `NODE_NOT_FOUND` | node | The node is no longer in the inventory. | Register the node again if it should be managed. |
| `VERSION_UNKNOWN` | node | The agent has not reported a usable version. | Wait for a heartbeat, or upgrade the agent by hand. |
| `SELF_UPGRADE_TIMEOUT` | node | An npm step of the upgrade did not finish in its time budget on the node. A new version that hangs when it is run reports SELF_UPGRADE_FAILED instead. A lifecycle script that hangs inside npm also ends up here: it cannot be told apart. | Check the network and disk speed of the node, then retry it. If every node hangs the same way, suspect the release. |
| `SELF_UPGRADE_UNAVAILABLE` | node | The agent cannot upgrade itself now: its layout, launcher, directories or npm are not usable. | Read the detail. Running `sudo magnus-agent install-service` once on the node usually repairs it. |
| `SELF_UPGRADE_LAUNCHER` | node | The new version needs a newer launcher than the node has. | Run `sudo magnus-agent install-service` once on the node. |
| `SELF_UPGRADE_ENGINE` | node | The new version does not support the Node.js on this node. | Upgrade Node.js on the node. |
| `SELF_UPGRADE_PACKAGE` | node | The agent refused to install a package other than magnus-agent. | Report this: the server sent an unexpected package name. |
| `SELF_UPGRADE_REFUSED` | node | The agent refused the version change. | Read the detail. A major version is crossed with `--allow-major` from 2.10.3 agents on, see docs/NODE_CREDENTIALS.md. |
| `SELF_UPGRADE_MAJOR_UNAUTHORIZED` | node | The request crosses a major version, and its major-upgrade authorization is missing, expired, for another node, version or tarball, or not signed by a server key this agent pins. | Start the run again from a server that authorizes major upgrades (`magnus-server agents upgrade --allow-major`); the node needs a bound node key (`magnus-agent identity show` reports bound). |
| `PREFLIGHT_NOT_WRITABLE` | node | The agent cannot write to its install directory. | Run `sudo magnus-agent install-service` again on the node, which repairs ownership. |
| `PREFLIGHT_DISK_LOW` | node | The install directory has less free space than an upgrade needs. | Free disk space on the node. |
| `PREFLIGHT_NPM` | node | npm is missing on the node or too old. | Install npm beside the agent's Node.js, or set MAGNUS_AGENT_NPM. |
| `PREFLIGHT_FROM_INCOMPLETE` | node | The running version is not complete under versions/, so a failed upgrade could not switch back. | Run `sudo magnus-agent install-service` again on the node. |
| `PREFLIGHT_ENGINE` | node | The target version does not support the Node.js on this node. | Upgrade Node.js on the node. |
| `NOT_REACHED` | node | The run ended before it reached this node. | Retry the run, once what ended it is dealt with. This node was not asked and did not change. |
| `RUN_STOPPED` | node | Someone stopped the run before it reached this node. | Retry the run when you want this node upgraded. This node was not asked and did not change. |
| `NOT_ELIGIBLE` | node | This node became ineligible at its turn, for a reason without a code of its own. | Read the detail, then retry the node. |
| `ALREADY_CURRENT` | expected | The node already runs the target version. | Nothing to do. |
| `SELF_UPGRADE_CURRENT` | expected | The agent already runs the target version. | Nothing to do. |
| `DOWNGRADE` | expected | The node runs a newer version than the target. | Nothing to do, or choose a newer target. |
| `MAJOR_VERSION` | expected | The change crosses a major version, which a run does only when asked to. | Pass --allow-major (allowMajor in the API) after reading the release notes; see docs/NODE_CREDENTIALS.md, "Moving agents across a major version". |
| `MAJOR_NEEDS_STEPPING_STONE` | expected | This agent cannot verify a major-upgrade authorization: it is older than 2.10.3. | Upgrade it within its major first (`magnus-server agents upgrade --to 2.10.3` for 2.10.x agents), then run the major upgrade again. |
| `SERVER_KEY_UNAVAILABLE` | node | The server could not read its signing key, so it cannot sign the major-upgrade authorization. | Check `magnus-server node-auth server-key status` and NODE_AUTH_SERVER_KEY_PATH, then retry the run. |
| `MAJOR_NEEDS_NODE_KEY` | expected | A major upgrade is authorized with the server key for a node key, and this node has no active node key. | Enroll the node (`magnus-agent enroll --token-file -`) or let it bind its key, then run the major upgrade again. |
| `NOT_SELF_UPGRADABLE` | expected | This agent cannot upgrade itself: it is too old, or not set up with the launcher. | Run `sudo magnus-agent install-service` once on the node. |
| `PROTOCOL_TOO_OLD` | expected | The agent speaks an older self-upgrade protocol. | Upgrade this agent by hand. |
| `SELF_UPGRADE_DISABLED` | expected | An operator switched self-upgrade off on this node, or it runs in a container or the legacy layout. | Nothing to do if that is intended. Otherwise set MAGNUS_AGENT_SELF_UPGRADE=true, pull a newer image, or run `sudo magnus-agent install-service` once. |
| `UPGRADE_IN_PROGRESS` | node | An upgrade is staged or on trial on this node, and it can still switch back. | Wait for its trial to end, then retry the node if it did not confirm. |
| `ALREADY_REVERTED` | node | This node already switched back from this exact version. | Read the reason. To try again, use allowRetryReverted (--retry-reverted). |
| `PREFLIGHT_UNAVAILABLE` | expected | An agent older than 1.1.8 has no preflight check; heartbeat data is used instead. | Nothing to do: the agent gains the check when it is upgraded. |
| `PREFLIGHT_UNREACHABLE` | expected | The preflight check got no answer. The node stays in the run, and dispatch decides. | Nothing to do unless the node then fails with AGENT_UNREACHABLE. |
<!-- upgrade-remedies:end -->

**Fences.** A fence is an ordering token the server owns, and the agent refuses anything at or below what it
last saw. An agent can be ahead after a database restore, or because an older build wrote timestamp-style
values. The agent then refuses with `STALE_FENCE` and says what it holds, without running anything. A
preflight or such a refusal moves the server's generation to that value + 1, under the node's admission lock
and audited as `agent.fence.advanced`. It only ever moves up. Only the node's own keys and decimal values
below a cap are accepted, so a malicious agent can only inflate its own counter. Above the cap the server
changes nothing and reports `FENCE_OVERFLOW`.

An agent older than 1.1.8 does not say what it holds: it answers `MANAGED_MUTATION_UNCERTAIN`, and the server
has to treat that as ambiguous. If such a node has a high fence, read it from
`.magnus/command-receipts/fence-*.json` on the node and raise the server side first:
`magnus-server agents fence NODE VALUE`. It only moves up, and it is audited. A run warns before the wave about
each selected node that cannot report its fence and has lease history (`FENCE_UNREPORTED`).

**Leases stuck `unknown`.** A 1.1.8 agent reports a refusal it can prove with a signature bound to the
request, the lease and the node, and the lease settles as `not-dispatched`. For a lease already stuck, the readiness
monitor (once an hour per node), a run or `magnus-server agents doctor --heal` asks a 1.1.8 agent, a minute past the
lease's deadline, what its ledger holds for that command. Only a signed account with no receipt, from a ledger that
shows it is this node's, settles it, audited as `agent.lease.recovered`; see docs/COMMAND_RESOURCE_LEASES.md for exactly what
proves what. A receipt leaves signed reconciliation as the only way out.

**What stays stuck, and the way out.** `LEDGER_MISSING`, `LEDGER_NO_FENCE` (no fence and no marker) and
`LEDGER_EVIDENCE_INCONSISTENT` (the fence accepted, with no receipt, claim or record of a failed admission) stay held, and no
signed reconciliation applies, since the agent refuses to reconcile a command it has no receipt for. Restore the ledger if it
moved, and the lease settles by itself. Otherwise Magnus has no way out: someone has to establish what the command did on the
node and change the lease row in the database by hand.

**There is no automatic way out on an older agent.** A lease stranded by an agent older than 1.1.8 with no receipt stays
held: it cannot be reconciled, since there is nothing to reconcile, and it blocks managed requests on that node, an upgrade
request included. The way out is to upgrade that agent by hand on the node. The monitor or `agents doctor --heal` can
then settle the lease.

On each node, the upgrade goes like this:

1. The server sends the exact version and its npm `sha512` integrity.
2. The agent downloads that tarball and refuses it if the integrity differs. It then installs it into
   `versions/<X>` and runs `npm audit signatures` (`MAGNUS_AGENT_UPGRADE_REQUIRE_PROVENANCE`).
3. The agent checks that the new version starts, points `./current` at it, and exits.
4. The launcher starts the new version on trial. The trial passes when, within
   `MAGNUS_AGENT_UPGRADE_CONFIRM_SECONDS` (default 180), the new version reports an accepted heartbeat
   and a signed probe of its own `GET /api/v1/health/check` over its listener reports the new version.
5. If the new version crashes twice or stays silent past the deadline, the launcher points `./current`
   back at the previous version and restarts it. The node then shows **Upgrade reverted**, with the
   reason.

The agent only writes inside its own install directory and never uses sudo. Nodes without network
access to the registry can use `MAGNUS_AGENT_UPGRADE_SOURCE_DIR` with tarballs copied to the node,
and the integrity check still applies.

Container agents (the `magnus-agent` image) do not upgrade themselves; pull a newer image instead.

## Turning automation off

If you run your own release process, set each switch you do not want:

| Switch | Where | Default | Effect when `false` |
|---|---|---|---|
| `MAGNUS_AUTO_MIGRATE` | server | `false` (`true` in `init` projects and images) | migrations run only through `magnus upgrade` or `magnus-server migrate` |
| `MAGNUS_AUTO_MIGRATE_BACKUP` | server | `true` | auto-migrate skips the dump (only if you back up another way) |
| `MAGNUS_UPDATE_CHECK` | server | `true` | no registry requests; no update notices |
| `MAGNUS_AGENT_UPGRADES` | server | `true` | the console action and `magnus-server agents upgrade` are refused |
| `MAGNUS_AGENT_SELF_UPGRADE` | agent | `true` (`false` in the agent image) | the agent refuses upgrade requests |
| `MAGNUS_LEGACY_GIT_SELF_UPDATE` | server | `false` | already off: the git pull/rebuild endpoints answer 410 |

Related settings: `MAGNUS_BACKUP_KEEP` (dumps kept, default 5), `MAGNUS_BACKUP_KEEP_DAYS` (dumps
younger than this are kept too, default 7), `MAGNUS_AUTO_MIGRATE_LOCK_TIMEOUT`
(seconds to wait for another instance's migration, default 600) and `MAGNUS_MIGRATE_DATABASE_URL`
(a direct connection for migrations, dumps and restores).

Do not run Watchtower or a scheduled pull against hosts you upgrade by hand.

## Release notes for maintainers

Every release documents what upgrades need to know:

- `release/<X.Y.Z>.json` holds the summary, whether the release breaks anything, the minimum version
  to upgrade from, new required and optional settings, removed settings, and the migrations the
  release ships.
- `prisma/migrations/<name>/magnus-impact.json` marks a migration `slow` or `one-way`, with a note.
  A migration without this file counts as `fast`.
- `CHANGELOG.md` lists new settings under **New environment variables** and slow or one-way
  migrations under **Migration impact**.

`npm run release:bump X.Y.Z` sets the version everywhere, and `npm run release:manifest` regenerates
the published manifest. `npm run release:manifest:check`, which also runs in `npm run verify`, fails
when any of these files disagree.
