/**
 * Put an Ardent profile's existing HiveMem identity under Magnus's credential renewal.
 *
 * New Agent and Enable HiveMem enroll an agent themselves, and the renewal job then keeps its
 * credential ahead of the deadline. A profile that got its HiveMem agent some other way keeps that
 * agent (its memories belong to it), so Magnus must renew the agent it has, not enroll another.
 * For that a HiveMem administrator makes Magnus's service identity the operator of record of the
 * agent (`actor_credential_assignment` in HiveMem's capabilities), and this records the profile
 * for renewal with the agent and workspace it already uses. Nothing is issued, delivered or
 * changed on the node or in HiveMem here; the first renewal is the first time Magnus acts.
 */
import type { ArdentFleetInstallation } from '@hivemagnus/magnus-contracts';
import { getDb } from '../db/index.js';
import { logAuditEvent } from './audit-service.js';
import { getArdentInstallation, getArdentProfileResource } from './ardent-service.js';
import { ardentHiveMemCapabilities, ardentHiveMemOperator, ardentHiveMemSettings, type ArdentHiveMemCapabilities, type ArdentHiveMemSettings } from './ardent-hivemem.js';
import { ardentHiveMemEnrolledByMagnus, recordArdentHiveMemCredential, renewalDueAt } from './ardent-hivemem-renewal.js';

/** HiveMem's longest agent credential lifetime. */
const MAX_LIFETIME_MS = 720 * 3_600_000;
/** How far another clock may be ahead of this one. */
const CLOCK_SLACK_MS = 5 * 60_000;

export type ArdentHiveMemAdoptRefusal =
  | 'INVALID_INPUT' | 'NODE_NOT_FOUND' | 'NODE_AMBIGUOUS' | 'HIVEMEM_NOT_CONFIGURED' | 'NODE_UNREACHABLE' | 'ARDENT_NOT_INSTALLED'
  | 'PROFILE_NOT_FOUND' | 'MEMORY_STATUS_UNAVAILABLE' | 'MEMORY_NOT_READY' | 'IDENTITY_MISMATCH' | 'ALREADY_TRACKED_AS_ANOTHER_IDENTITY'
  | 'IDENTITY_TRACKED_FOR_ANOTHER_PROFILE' | 'HIVEMEM_UNAVAILABLE' | 'HIVEMEM_RENEWAL_UNSUPPORTED' | 'HIVEMEM_ASSIGNMENT_UNSUPPORTED'
  | 'NOT_ADOPTED' | 'ENROLLED_BY_MAGNUS' | 'RENEWAL_IN_PROGRESS' | 'RECORD_CHANGED';

/** Why a profile was not adopted. `remedy` says what to do about it. */
export class ArdentHiveMemAdoptRefused extends Error {
  constructor(readonly code: ArdentHiveMemAdoptRefusal, detail: string, readonly remedy?: string) {
    super(detail);
    this.name = 'ArdentHiveMemAdoptRefused';
  }
}

export interface ArdentHiveMemAdoptInput {
  /** Node name, host name or id. */
  node: string;
  profile: string;
  agentId: string;
  workspaceId: string;
  /** When the credential the profile holds now expires (ISO 8601). */
  expiresAt: string;
  /** When that credential was issued (ISO 8601). Default: now. */
  issuedAt?: string | undefined;
  /** Check everything and record nothing. */
  dryRun?: boolean | undefined;
  actorId?: string | undefined;
}

/**
 * Where the renewal of a recorded credential stands. `recovery-required`: held, the job does not
 * touch it. `expired`: its deadline passed. `renewal-failing`: the last attempts failed and are
 * retried. Only the first two need `recover`.
 */
export type ArdentHiveMemRenewalState = 'ok' | 'renewal-failing' | 'expired' | 'recovery-required';

export interface ArdentHiveMemAdoptResult {
  outcome: 'adopted' | 'already-adopted' | 'dry-run';
  node: { id: string; name: string };
  profile: string;
  agentId: string;
  workspaceId: string;
  issuedAt: string;
  expiresAt: string;
  nextRenewalAt: string;
  /** For `already-adopted`: how the renewal of the existing record stands. */
  state?: ArdentHiveMemRenewalState;
  /** For `already-adopted`: the last renewal error, when there is one. */
  lastError?: string | null;
  /**
   * Magnus's operator string in HiveMem (`credential_operator` of `GET v1/auth/me`): what a HiveMem
   * administrator names in the assign request. Null when HiveMem did not say.
   */
  operatorId: string | null;
  /** How Magnus signs in to HiveMem, without any secret: where to look when `operatorId` is null. */
  operator: string;
}

export interface ArdentHiveMemAdoptDeps {
  settings(): ArdentHiveMemSettings | null;
  capabilities(settings: ArdentHiveMemSettings): Promise<ArdentHiveMemCapabilities>;
  operator(settings: ArdentHiveMemSettings): Promise<string | null>;
  installation(nodeId: string): Promise<ArdentFleetInstallation>;
  read<T>(nodeId: string, profile: string, resource: string): Promise<T>;
  now(): Date;
}

const defaultDeps: ArdentHiveMemAdoptDeps = {
  settings: () => ardentHiveMemSettings(),
  capabilities: settings => ardentHiveMemCapabilities(settings),
  operator: settings => ardentHiveMemOperator(settings),
  installation: getArdentInstallation,
  read: (nodeId, profile, resource) => getArdentProfileResource(nodeId, profile, resource) as never,
  now: () => new Date(),
};

const clean = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[token]').slice(0, 300);

function instant(value: string, name: string): Date {
  // A date without a time or zone would be read in this machine's zone: ask for the full form.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value)))
    throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', `${name} must be an ISO 8601 time with a zone, such as 2027-01-02T03:04:05Z`);
  return new Date(value);
}

/** How Magnus signs in to HiveMem, for the administrator who assigns it. Never a secret. */
export function ardentHiveMemOperatorHint(settings: ArdentHiveMemSettings): string {
  const where = 'HiveMem names the operators of record of an agent; an agent Magnus already renews shows the operator to assign.';
  return settings.auth.kind === 'oathweave'
    ? `Magnus signs in to HiveMem as the Oathweave client ${settings.auth.clientId} (token endpoint ${settings.auth.tokenUrl}). Its operator is the HiveMem principal that client is linked to. ${where}`
    : `Magnus signs in to HiveMem with the static token in MAGNUS_ARDENT_HIVEMEM_ENROLLMENT_TOKEN. Its operator is that token's HiveMem principal. ${where}`;
}

/**
 * Magnus's own operator string in HiveMem, read with the HiveMem settings Magnus renews with.
 * Throws `ArdentHiveMemAdoptRefused` when it cannot be read.
 */
export async function ardentHiveMemOperatorOfMagnus(overrides: Partial<Pick<ArdentHiveMemAdoptDeps, 'settings' | 'operator'>> = {}): Promise<string> {
  const deps = { ...defaultDeps, ...overrides };
  let settings: ArdentHiveMemSettings | null;
  try { settings = deps.settings(); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('HIVEMEM_NOT_CONFIGURED', `HiveMem enrollment is misconfigured: ${clean(error)}`); }
  if (!settings) throw new ArdentHiveMemAdoptRefused('HIVEMEM_NOT_CONFIGURED', 'Magnus has no HiveMem enrollment settings',
    'Set MAGNUS_ARDENT_HIVEMEM_URL with an Oathweave client (MAGNUS_ARDENT_HIVEMEM_CLIENT_ID, _CLIENT_SECRET, _TOKEN_URL) or MAGNUS_ARDENT_HIVEMEM_ENROLLMENT_TOKEN, and pass the same --env-file the server starts with.');
  let operator: string | null;
  try { operator = await deps.operator(settings); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('HIVEMEM_UNAVAILABLE', `Could not ask HiveMem who Magnus is: ${clean(error)}`,
    'Check MAGNUS_ARDENT_HIVEMEM_URL and Magnus\'s HiveMem credential, then run the command again.'); }
  if (!operator) throw new ArdentHiveMemAdoptRefused('HIVEMEM_ASSIGNMENT_UNSUPPORTED', 'This HiveMem does not report an operator string (no credential_operator in v1/auth/me)',
    `Upgrade HiveMem to 1.15.0 or later (it advertises actor_credential_assignment). ${ardentHiveMemOperatorHint(settings)}`);
  return operator;
}

type Deps = ArdentHiveMemAdoptDeps;
interface NodeRef { id: string; name: string }

/** The credential's issue time and deadline, as given and plausible. */
function credentialWindow(input: { expiresAt: string; issuedAt?: string | undefined }, now: Date, action: 'adopt' | 'recover'): { issuedAt: Date; expiresAt: Date } {
  const expiresAt = instant(input.expiresAt, '--expires-at');
  const issuedAt = input.issuedAt === undefined ? now : instant(input.issuedAt, '--issued-at');
  if (expiresAt.getTime() <= now.getTime()) throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', `--expires-at ${expiresAt.toISOString()} is in the past: an expired credential cannot be renewed`,
    `Have a HiveMem administrator reissue the credential, deliver it to the profile, and ${action} it with the new deadline.`);
  if (issuedAt.getTime() > now.getTime() + CLOCK_SLACK_MS) throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', '--issued-at is in the future');
  if (expiresAt.getTime() - issuedAt.getTime() > MAX_LIFETIME_MS + CLOCK_SLACK_MS || expiresAt.getTime() <= issuedAt.getTime())
    throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', 'A HiveMem agent credential lasts at most 720 hours: --expires-at must be after --issued-at (default: now) and within 720 hours of it');
  return { issuedAt, expiresAt };
}

function profileId(profile: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', 'PROFILE must be an Ardent profile id ([A-Za-z0-9_-], at most 64 characters)');
}

async function managedNode(name: string): Promise<NodeRef> {
  const nodes = await getDb().node.findMany({ where: { OR: [{ id: name }, { name }, { hostname: name }] }, select: { id: true, name: true }, take: 3 });
  if (nodes.length === 0) throw new ArdentHiveMemAdoptRefused('NODE_NOT_FOUND', `Unknown node: ${name}`);
  if (nodes.length > 1) throw new ArdentHiveMemAdoptRefused('NODE_AMBIGUOUS', `More than one node matches ${name}: ${nodes.map(node => `${node.name} (${node.id})`).join(', ')}`, 'Name the node by its id.');
  return nodes[0]!;
}

function hiveMemSettings(deps: Deps): ArdentHiveMemSettings {
  let settings: ArdentHiveMemSettings | null;
  try { settings = deps.settings(); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('HIVEMEM_NOT_CONFIGURED', `HiveMem enrollment is misconfigured: ${clean(error)}`); }
  if (!settings) throw new ArdentHiveMemAdoptRefused('HIVEMEM_NOT_CONFIGURED', 'Magnus has no HiveMem enrollment settings, so nothing would renew this credential',
    'Set MAGNUS_ARDENT_HIVEMEM_URL with an Oathweave client (MAGNUS_ARDENT_HIVEMEM_CLIENT_ID, _CLIENT_SECRET, _TOKEN_URL) or MAGNUS_ARDENT_HIVEMEM_ENROLLMENT_TOKEN, and pass the same --env-file the server starts with.');
  return settings;
}

/**
 * The profile must exist on the node and report HiveMem ready, now, with exactly this identity.
 * `claimed` says where the expected identity comes from, for the refusal.
 */
async function assertProfileUsesIdentity(deps: Deps, node: NodeRef, profile: string, identity: { agentId: string; workspaceId: string }, claimed: 'given' | 'recorded'): Promise<void> {
  let installation: ArdentFleetInstallation;
  try { installation = await deps.installation(node.id); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('NODE_UNREACHABLE', `Could not read Ardent on ${node.name}: ${clean(error)}`); }
  if (!installation.reachable) throw new ArdentHiveMemAdoptRefused('NODE_UNREACHABLE', `Node ${node.name} is unreachable: ${installation.error ?? 'no answer'}`);
  if (!installation.installed) throw new ArdentHiveMemAdoptRefused('ARDENT_NOT_INSTALLED', `Ardent is not installed on ${node.name}`);
  if (!installation.profiles.some(item => item.id === profile)) throw new ArdentHiveMemAdoptRefused('PROFILE_NOT_FOUND',
    `Ardent on ${node.name} has no profile ${profile} (it has: ${installation.profiles.map(item => item.id).join(', ') || 'none'})`);
  let memory: { status?: unknown; agent_id?: unknown; workspace_id?: unknown; reason?: unknown } | null;
  try { memory = await deps.read(node.id, profile, 'memory/status'); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('MEMORY_STATUS_UNAVAILABLE', `Could not read the memory status of ${profile} on ${node.name}: ${clean(error)}`,
    'The profile must be running and report HiveMem ready first.'); }
  if (memory?.status !== 'ready') throw new ArdentHiveMemAdoptRefused('MEMORY_NOT_READY',
    `Profile ${profile} on ${node.name} reports HiveMem ${String(memory?.status ?? 'unknown')}${typeof memory?.reason === 'string' ? `: ${memory.reason.slice(0, 200)}` : ''}`,
    'Fix the profile\'s HiveMem connection first; a credential that does not work is not recorded.');
  if (memory.agent_id !== identity.agentId || memory.workspace_id !== identity.workspaceId) throw new ArdentHiveMemAdoptRefused('IDENTITY_MISMATCH',
    `Profile ${profile} on ${node.name} uses HiveMem agent ${String(memory.agent_id)} in workspace ${String(memory.workspace_id)}, not ${identity.agentId} in ${identity.workspaceId}`
      + (claimed === 'recorded' ? ', which Magnus has on record' : ''),
    claimed === 'recorded' ? 'The record is left as it is. Point the profile back at the recorded identity, or have an administrator remove the record before adopting the new one.'
      : 'Adopt the identity the profile uses, or correct the profile first.');
}

/** HiveMem, asked as Magnus, must be able to renew an agent for an operator an administrator assigned. */
async function assertHiveMemCanRenewAssigned(deps: Deps, settings: ArdentHiveMemSettings, identity: { agentId: string; workspaceId: string }): Promise<void> {
  let capabilities: ArdentHiveMemCapabilities;
  try { capabilities = await deps.capabilities(settings); }
  catch (error: unknown) { throw new ArdentHiveMemAdoptRefused('HIVEMEM_UNAVAILABLE', `Could not read HiveMem's capabilities as Magnus: ${clean(error)}`,
    'Check MAGNUS_ARDENT_HIVEMEM_URL and Magnus\'s HiveMem credential, then run the command again.'); }
  if (!capabilities.renewal) throw new ArdentHiveMemAdoptRefused('HIVEMEM_RENEWAL_UNSUPPORTED',
    'This HiveMem cannot renew agent credentials (no actor_credential_renewal capability)', 'Upgrade HiveMem, then run the command again.');
  if (!capabilities.assignment) throw new ArdentHiveMemAdoptRefused('HIVEMEM_ASSIGNMENT_UNSUPPORTED',
    'This HiveMem cannot assign an operator of record to an existing agent (no actor_credential_assignment capability), so Magnus could never renew an agent it did not enroll',
    `Upgrade HiveMem to 1.15.0 or later (it advertises actor_credential_assignment), have a HiveMem administrator assign Magnus as operator of record of ${identity.agentId} in workspace ${identity.workspaceId}, then run the command again.`);
}

/** How the renewal of a record stands. */
export function ardentHiveMemRenewalState(row: { expiresAt: Date; failures: number; recoveryRequired: boolean }, now: Date): ArdentHiveMemRenewalState {
  return row.recoveryRequired ? 'recovery-required' : row.expiresAt.getTime() <= now.getTime() ? 'expired' : row.failures > 0 ? 'renewal-failing' : 'ok';
}

/**
 * Check that the profile really uses this HiveMem identity and that HiveMem lets an assigned
 * operator renew it, then record it for renewal. Throws `ArdentHiveMemAdoptRefused` otherwise.
 *
 * Adopting an identity that is already recorded changes nothing, whatever its state: the result
 * says how its renewal stands, and a record that is held or expired is put back with `recover`.
 */
export async function adoptArdentHiveMemIdentity(input: ArdentHiveMemAdoptInput, overrides: Partial<ArdentHiveMemAdoptDeps> = {}): Promise<ArdentHiveMemAdoptResult> {
  const deps = { ...defaultDeps, ...overrides };
  const db = getDb();
  const now = deps.now();

  profileId(input.profile);
  if (!/^[a-z0-9_-]{2,32}$/.test(input.agentId)) throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', '--agent must be a HiveMem agent id ([a-z0-9_-], 2 to 32 characters)');
  if (!/^[a-z0-9_-]{1,100}$/.test(input.workspaceId)) throw new ArdentHiveMemAdoptRefused('INVALID_INPUT', '--workspace must be a HiveMem workspace id ([a-z0-9_-], at most 100 characters)');
  const { issuedAt, expiresAt } = credentialWindow(input, now, 'adopt');
  const node = await managedNode(input.node);
  const settings = hiveMemSettings(deps);
  await assertProfileUsesIdentity(deps, node, input.profile, input, 'given');

  const operator = ardentHiveMemOperatorHint(settings);
  // Magnus's operator string is a convenience for the administrator: adoption does not depend on it.
  const describe = async (outcome: ArdentHiveMemAdoptResult['outcome'], issued: Date, expires: Date, next: Date): Promise<ArdentHiveMemAdoptResult> => ({
    outcome, node, profile: input.profile, agentId: input.agentId, workspaceId: input.workspaceId,
    issuedAt: issued.toISOString(), expiresAt: expires.toISOString(), nextRenewalAt: next.toISOString(),
    operatorId: await deps.operator(settings).catch(() => null), operator });

  const existing = await db.ardentHiveMemCredential.findUnique({ where: { nodeId_profile: { nodeId: node.id, profile: input.profile } } });
  if (existing) {
    if (existing.agentId !== input.agentId || existing.workspaceId !== input.workspaceId) throw new ArdentHiveMemAdoptRefused('ALREADY_TRACKED_AS_ANOTHER_IDENTITY',
      `Magnus already renews profile ${input.profile} on ${node.name} as HiveMem agent ${existing.agentId} in workspace ${existing.workspaceId}`,
      'That record is left as it is. If the profile was moved to another identity on purpose, an administrator must remove the old record first.');
    // The same identity again: nothing changes, whatever deadline was passed this time. A record
    // that is held or failing stays so; the result says it, and `recover` is the way back.
    return { ...await describe('already-adopted', existing.issuedAt, existing.expiresAt, existing.nextAttemptAt),
      state: ardentHiveMemRenewalState(existing, now), lastError: existing.lastError };
  }
  // Two records renewing one agent would each end the other's credential.
  const elsewhere = await db.ardentHiveMemCredential.findFirst({ where: { agentId: input.agentId, workspaceId: input.workspaceId }, select: { nodeId: true, profile: true } });
  if (elsewhere) throw new ArdentHiveMemAdoptRefused('IDENTITY_TRACKED_FOR_ANOTHER_PROFILE',
    `Magnus already renews HiveMem agent ${input.agentId} in workspace ${input.workspaceId} for profile ${elsewhere.profile} on node ${elsewhere.nodeId}`,
    'One HiveMem agent belongs to one profile: two profiles sharing it would end each other\'s credential at every renewal.');

  await assertHiveMemCanRenewAssigned(deps, settings, input);

  const nextRenewalAt = renewalDueAt(issuedAt, expiresAt);
  if (input.dryRun) return await describe('dry-run', issuedAt, expiresAt, nextRenewalAt);

  // Never over a record that appeared meanwhile: create only, then read what is there.
  await recordArdentHiveMemCredential({ nodeId: node.id, profile: input.profile, agentId: input.agentId, workspaceId: input.workspaceId,
    expiresAt: expiresAt.toISOString(), issuedAt, adopt: true });
  const recorded = await db.ardentHiveMemCredential.findUnique({ where: { nodeId_profile: { nodeId: node.id, profile: input.profile } } });
  if (!recorded || recorded.agentId !== input.agentId || recorded.workspaceId !== input.workspaceId) throw new ArdentHiveMemAdoptRefused('ALREADY_TRACKED_AS_ANOTHER_IDENTITY',
    `Another record for profile ${input.profile} on ${node.name} appeared while this command ran`, 'Run the command again to see it.');
  await logAuditEvent({ action: 'ardent.hivemem.adopt', actorId: input.actorId ?? 'system:magnus-server-cli', actorType: 'system', targetType: 'ardent-profile',
    targetId: `${node.id}:${input.profile}`, details: { nodeId: node.id, nodeName: node.name, profile: input.profile, agentId: input.agentId,
      workspaceId: input.workspaceId, issuedAt: recorded.issuedAt.toISOString(), expiresAt: recorded.expiresAt.toISOString(),
      nextRenewalAt: recorded.nextAttemptAt.toISOString() } });
  return await describe('adopted', recorded.issuedAt, recorded.expiresAt, recorded.nextAttemptAt);
}

export interface ArdentHiveMemRecoverInput {
  /** Node name, host name or id. */
  node: string;
  profile: string;
  /** When the credential the profile holds now expires (ISO 8601). */
  expiresAt: string;
  /** When that credential was issued (ISO 8601). Default: now. */
  issuedAt?: string | undefined;
  /** Check everything and change nothing. */
  dryRun?: boolean | undefined;
  actorId?: string | undefined;
}

export interface ArdentHiveMemRecoverResult {
  outcome: 'recovered' | 'dry-run';
  node: { id: string; name: string };
  profile: string;
  agentId: string;
  workspaceId: string;
  issuedAt: string;
  expiresAt: string;
  nextRenewalAt: string;
  /** How the record stood before. */
  previous: { state: ArdentHiveMemRenewalState; expiresAt: string; failures: number; lastError: string | null; pendingRequest: boolean };
  /** True when the first renewal is due at once instead of at half-life (see below). */
  renewsNow: boolean;
}

/**
 * Put an adopted identity back under renewal after its credential was reissued by hand.
 *
 * A renewal that HiveMem refused for good (a receipt that expired or belongs to another request,
 * a changed destination) is held: the job leaves the record alone, because it cannot know whether
 * a credential was issued. The same goes, in effect, for a credential that expired. A HiveMem
 * administrator then reissues the agent's credential and it is delivered to the profile; this
 * records that credential's deadline and lets the job renew the same agent again. The live checks
 * are those of `adopt`, against the identity on record. Only an adopted identity is recovered
 * this way: one Magnus enrolled is recovered with Enable HiveMem, where Magnus issues the
 * replacement itself and records HiveMem's own answer instead of a deadline typed by hand.
 *
 * What clearing an abandoned request can and cannot do. A record may hold a prepared request
 * (`pendingJson`: the operation key and wire policy, never a token) whose credential HiveMem may
 * have issued but which never reached the profile.
 * - It is never sent again: its key lives only in that field, the field is cleared in the same
 *   statement that reopens the record, and the next renewal draws a new random key. No stale
 *   worker can still use it either: a claim is checked against the lease token before every call
 *   to HiveMem and to the node, the reset clears the token, and the reset itself is refused while
 *   an unexpired lease exists.
 * - Even sent again it could not produce a credential: HiveMem answers a known operation ID with
 *   its stored receipt or 410, never with a second token.
 * - The credential it may have issued is not revived by forgetting it. HiveMem counts credential
 *   generations per agent; the administrator's reissue is a later generation, and an earlier one
 *   is accepted only inside the grace period of the renewal that replaced it.
 * - What forgetting it could hide is the opposite case: nothing was reissued, and the profile
 *   reads "ready" only because the credential it holds is inside such a grace period. The record
 *   would then look healthy until that credential stops. So a record that was held or had a
 *   prepared request is renewed at once instead of at half-life: Magnus issues a credential it
 *   knows and delivers it, or the failure shows within minutes.
 */
export async function recoverArdentHiveMemIdentity(input: ArdentHiveMemRecoverInput, overrides: Partial<ArdentHiveMemAdoptDeps> = {}): Promise<ArdentHiveMemRecoverResult> {
  const deps = { ...defaultDeps, ...overrides };
  const db = getDb();
  const now = deps.now();

  profileId(input.profile);
  const { issuedAt, expiresAt } = credentialWindow(input, now, 'recover');
  const node = await managedNode(input.node);
  const settings = hiveMemSettings(deps);

  const row = await db.ardentHiveMemCredential.findUnique({ where: { nodeId_profile: { nodeId: node.id, profile: input.profile } } });
  if (!row) throw new ArdentHiveMemAdoptRefused('NOT_ADOPTED', `Magnus has no HiveMem credential on record for profile ${input.profile} on ${node.name}`,
    'There is nothing to recover. Use `magnus-server ardent hivemem adopt` to record an existing identity.');
  if (ardentHiveMemEnrolledByMagnus(row)) throw new ArdentHiveMemAdoptRefused('ENROLLED_BY_MAGNUS',
    `Magnus enrolled HiveMem agent ${row.agentId} for profile ${input.profile} on ${node.name} itself`,
    'Run Enable HiveMem on the profile: Magnus then issues the replacement credential and records it. `recover` is for an adopted identity, whose credential is reissued by hand.');
  await assertProfileUsesIdentity(deps, node, input.profile, row, 'recorded');
  await assertHiveMemCanRenewAssigned(deps, settings, row);
  if (row.leaseUntil && row.leaseUntil.getTime() > now.getTime()) throw new ArdentHiveMemAdoptRefused('RENEWAL_IN_PROGRESS',
    `A renewal of profile ${input.profile} on ${node.name} is in progress (claimed until ${row.leaseUntil.toISOString()})`, 'Let it finish, then run the command again.');

  const previous = { state: ardentHiveMemRenewalState(row, now), expiresAt: row.expiresAt.toISOString(), failures: row.failures, lastError: row.lastError,
    pendingRequest: row.pendingJson !== null };
  // See above: after a hold or an abandoned request, renew at once; otherwise at half-life, as for any credential.
  const renewsNow = row.recoveryRequired || row.pendingJson !== null;
  const nextAttemptAt = renewsNow ? now : renewalDueAt(issuedAt, expiresAt);
  const describe = (outcome: ArdentHiveMemRecoverResult['outcome']): ArdentHiveMemRecoverResult => ({ outcome, node, profile: input.profile, agentId: row.agentId,
    workspaceId: row.workspaceId, issuedAt: issuedAt.toISOString(), expiresAt: expiresAt.toISOString(), nextRenewalAt: nextAttemptAt.toISOString(), previous, renewsNow });
  if (input.dryRun) return describe('dry-run');

  // One statement, and only on the record as it was read: unchanged since, the same identity, and
  // with no unexpired claim. A renewal that started meanwhile wins and this is refused.
  const reset = await db.ardentHiveMemCredential.updateMany({
    where: { id: row.id, updatedAt: row.updatedAt, agentId: row.agentId, workspaceId: row.workspaceId, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    data: { issuedAt, expiresAt, nextAttemptAt, failures: 0, lastError: null, recoveryRequired: false, pendingJson: null, leaseUntil: null, leaseToken: null } });
  if (reset.count !== 1) throw new ArdentHiveMemAdoptRefused('RECORD_CHANGED', `The record of profile ${input.profile} on ${node.name} changed while this command ran`,
    'Nothing was changed. Run the command again to see how it stands now.');
  await logAuditEvent({ action: 'ardent.hivemem.recover', actorId: input.actorId ?? 'system:magnus-server-cli', actorType: 'system', targetType: 'ardent-profile',
    targetId: `${node.id}:${input.profile}`, details: { nodeId: node.id, nodeName: node.name, profile: input.profile, agentId: row.agentId, workspaceId: row.workspaceId,
      issuedAt: issuedAt.toISOString(), expiresAt: expiresAt.toISOString(), nextRenewalAt: nextAttemptAt.toISOString(), renewsNow,
      previousState: previous.state, previousExpiresAt: previous.expiresAt, previousFailures: previous.failures, previousError: previous.lastError,
      abandonedPendingRequest: previous.pendingRequest } });
  return describe('recovered');
}
