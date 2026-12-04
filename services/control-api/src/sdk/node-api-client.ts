import type { HiveSkillsTargetPosture, HiveSkillsSyncInput } from '@hivemagnus/magnus-contracts';
import { embermendOperationSchema, embermendNodeCapabilitiesSchema, embermendNativeResultSchema, type EmbermendOperation } from '@hivemagnus/magnus-contracts/embermend';
import { createHash, randomUUID } from 'node:crypto';
import { assertLiveExecution } from '../config/rehearsal.js';
import { agentAuthHeaders, agentRefusesSignedManagedHttp, forgetAgentServerKeyPins, unsignedAgentAuthHeaders } from '../services/node-agent-auth.js';
import { nodeAuthMode } from '../services/node-auth-config.js';
import { MANAGED_CLAIM_HEADER, credentialMutationIdentity, httpIdentity, httpReceiptBody, managedHttpRequestSchema } from '../security/managed-http.js';
import { nativeCompletionDescriptor, nativeCompletionResourceKey } from '../security/native-completion-registry.js';
import { COMMAND_COMPLETION_REGISTRY, COMMAND_COMPLETION_REGISTRY_SHA256, commandCompletionDescriptor } from '../security/command-completion-registry.js';
import { commandReconciliationSchema } from '../schemas/command-reconciliation.js';
import { admitResourceCommand, markResourceDispatched, failResourceCommand, settleResourceResult, settleResourceReconciliation, type ResourceAdmission, type ResourceCommandContext } from '../services/command-resource-leases.js';
import { commandFenceSchema, commandResultSchema, softwareStatusResponseSchema } from '../schemas/node-responses.js';
import { advanceCommandFence } from '../services/command-fence-repair.js';
import type { CronEnrollmentStage, ManagedCronIdentity, ManagedCronSpec, SchedulerSourceSettlement } from '../schemas/managed-cron.js';
import { commandRequestDigest, type CommandRequest } from '../security/command-request.js';
import ky, { HTTPError, type AfterResponseState, type KyInstance } from 'ky';
import { HttpError } from '../middleware/error-handler.js';
import { z } from 'zod';
import { agentUpgradePreflightSchema, ARDENT_IF_RANGE_PATTERN, ARDENT_RANGE_PATTERN, ArdentContextAdoptionInputSchema, ardentTraceHeaders, type AgentUpgradePreflight, type ArdentNodeState } from '@hivemagnus/magnus-contracts';
import type {
  ApiResponse,
  HealthSnapshot,
  CommandResult,
  CronJobSpec,
  CronJobCreateRequest,
  CronJobUpdateRequest,
  FileReadResponse,
  SkillInstallation,
  DiscoveredSkill,
  HermesNodeState,
  HermesManagedConfiguration,
  CodexNodeState,
  CodexDeviceAuthSession,
  SystemUpdateInfo,
} from '../types/index.js';
import { RESULT_SIGNING_PREVIOUS_SECRET, RESULT_SIGNING_SECRET } from '../utils/env.js';
import { nodeEvidencePolicy } from '../services/node-evidence-policy.js';
import { commandReconciliationKey, decisionIdentity, verifyNodeDecision } from '../services/server-authorization.js';
import { correlateSkillPublicationNoEffect } from '../services/skill-publication-settlement.js';
import {
  commandResultSigningPayload,
  type CommandAbsence,
  type CommandRefusal,
  type SignedCommandResult,
  verifyCommandResultSignature,
} from '../security/command-result-signature.js';
import { commandReconciliationSigningPayload as sharedCommandReconciliationSigningPayload, type EvidenceSignature } from '../security/node-evidence.js';
import { assertManagedMutationReach, assertNodeCommandReach, prepareNodeReach } from '../services/control-host-reach.js';

/** Wire format shared with the node ledger; cross-wire tests guard canonicalization. */
export { commandReconciliationSchema } from '../schemas/command-reconciliation.js';
export type CommandReconciliationAssertion = z.infer<typeof commandReconciliationSchema>;
export interface ExpectedCommandReceipt { nodeFqdn: string; requestSha256: string }
export type CommandReceipt = { commandId: string; requestSha256: string } & (
  { state: 'running' | 'unknown'; result?: never; reconciliation?: never }
  | { state: 'completed'; result: SignedCommandResult; reconciliation?: never }
  | { state: 'reconciled'; result?: never; reconciliation: CommandReconciliationAssertion }
);
export function commandReconciliationSigningPayload(assertion: Omit<CommandReconciliationAssertion, 'signature'>): string {
  return sharedCommandReconciliationSigningPayload(assertion);
}
function verifiedReconciliation(raw: unknown, commandId: string, expected: ExpectedCommandReceipt | undefined, fresh: boolean, nodeToken: string,
  nodeId: string | undefined): CommandReconciliationAssertion {
  const assertion = commandReconciliationSchema.parse(raw);
  if (!expected || !/^[a-f0-9]{64}$/.test(expected.requestSha256) || !expected.nodeFqdn
    || assertion.commandId !== commandId || assertion.nodeFqdn !== expected.nodeFqdn
    || assertion.requestSha256 !== expected.requestSha256
    || (fresh && (assertion.expiresAt <= Date.now() || assertion.expiresAt > Date.now() + 300_000)))
    throw new Error('Command reconciliation authority, expected node, digest, or validity differs');
  // This server's own decision for this node: its server-key signature, or (agents without a node key) the HMAC.
  const key = commandReconciliationKey();
  // An HMAC-only decision needs the dedicated key, never one that doubles as another credential.
  if (assertion.serverSignature === undefined && (key === null || key === nodeToken))
    throw new Error('Command reconciliation authority, expected node, digest, or validity differs');
  // A server signature binds a node id, so it is checked only when the caller knows which node it called.
  const payload = commandReconciliationSigningPayload(assertion);
  const verified = nodeId ? verifyNodeDecision(nodeId, 'command-reconciliation', payload, assertion)
    : assertion.serverSignature === undefined && verifyNodeDecision('unnamed-node', 'command-reconciliation', payload, assertion);
  if ((key !== null && key === nodeToken) || !verified)
    throw new Error('Command reconciliation signature verification failed');
  return assertion;
}

// ─── Node API Client — used by the control-api to talk to node-manager agents ───

export interface NodeApiClientOptions {
  baseUrl: string;
  /** The shared node secret, sent only while the node still needs it (services/node-agent-auth.ts). */
  nodeToken: string;
  /** Inventory id of the node being called; requests are signed for it. Defaults to `resourceNodeId`. */
  nodeId?: string;
  timeout?: number;
  resourceNodeId?: string;
  resourceActorId?: string;
  resourceScope?: 'ardent-managed-http';
}

export interface ManagedMutationEvidence {
  commandId: string;
  commandSha256: string;
  receiptSha256: string;
  acknowledgedAt: Date;
}

export interface ManagedMutationResult<T> {
  response: T;
  evidence: ManagedMutationEvidence;
}

/**
 * An agent running with MAGNUS_AGENT_PRIVILEGED=false answers root-only routes
 * (cron, users, system updates, Ardent actions) with 403 AGENT_NOT_PRIVILEGED.
 * Surface that as a non-retryable "feature disabled on this node" error.
 */
export const AGENT_NOT_PRIVILEGED = 'AGENT_NOT_PRIVILEGED';

async function rejectUnprivilegedAgent({ response }: AfterResponseState): Promise<void> {
  if (response.status !== 403) return;
  type Denial = { error?: { code?: unknown; feature?: unknown } };
  let body: Denial;
  try { body = await response.clone().json() as Denial; } catch { return; }
  if (body?.error?.code !== AGENT_NOT_PRIVILEGED) return;
  const feature = typeof body.error.feature === 'string' ? body.error.feature.slice(0, 64) : 'feature';
  throw new HttpError(409, AGENT_NOT_PRIVILEGED,
    `${feature} is disabled on this node: agent is not privileged (MAGNUS_AGENT_PRIVILEGED=false)`);
}

/** Whether an error means the target agent has the feature disabled. */
export function isAgentNotPrivileged(error: unknown): boolean {
  return error instanceof HttpError && error.code === AGENT_NOT_PRIVILEGED;
}

/** `{ success: false, error: { code, message } }` from an agent reply (object or JSON text). */
export function agentErrorBody(raw: unknown): { code: string; message: string } | null {
  let value = raw;
  if (typeof raw === 'string') { try { value = JSON.parse(raw) as unknown; } catch { return null; } }
  const error = (value as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (!error || typeof error.code !== 'string') return null;
  return { code: error.code.slice(0, 64), message: typeof error.message === 'string' ? error.message.slice(0, 1000) : error.code };
}

/** The agent answered a mutation with an error status. `agentStatus` is not an HTTP status for our callers. */
export class AgentResponseError extends Error {
  readonly agentStatus: number;
  readonly code: string | null;
  readonly agentMessage: string | null;
  constructor(agentStatus: number, body: { code: string; message: string } | null) {
    super(`Native mutation completed with HTTP ${agentStatus}${body ? `: ${body.code}: ${body.message}` : ''}`);
    this.name = 'AgentResponseError';
    this.agentStatus = agentStatus;
    this.code = body?.code ?? null;
    this.agentMessage = body?.message ?? null;
  }
}

/** Thrown by `upgradeAgent` for every failure before the request left: the node is untouched. */
export class NotDispatchedError extends HttpError {
  readonly dispatched = false;
  constructor(code: string, message: string, cause?: unknown) {
    super(409, code, message);
    this.name = 'NotDispatchedError';
    if (cause !== undefined) this.cause = cause;
  }
}

/** The request may have reached the agent but no answer came back. */
export class DispatchOutcomeUnknownError extends Error {
  readonly code = 'MUTATION_OUTCOME_UNKNOWN';
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'DispatchOutcomeUnknownError';
    if (cause !== undefined) this.cause = cause;
  }
}

const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/** A connection that never opened cannot have carried the request. */
export function isConnectError(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 5; current = (current as { cause?: unknown }).cause, depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && CONNECT_ERRORS.has(code)) return true;
  }
  return false;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000);
}

/** A managed request the agent proved it refused; set on the error by settleFailedDispatch once the lease settled. */
export interface CertainRefusal { code: string; message: string }
const certainRefusalOf = (error: unknown): CertainRefusal | undefined => (error as { certainRefusal?: CertainRefusal } | null)?.certainRefusal;

/** The signed refusal in an agent's error reply. An older agent, or a reply without one, says nothing about execution. */
export function parseAgentRefusal(error: unknown): (CommandRefusal & { message: string }) | null {
  if (!(error instanceof HTTPError)) return null;
  const body = (error.data ?? null) as { error?: { executed?: unknown; message?: unknown; refusal?: Partial<CommandRefusal> } } | null;
  const refusal = body?.error?.refusal;
  if (body?.error?.executed !== false || !refusal || typeof refusal.commandId !== 'string' || typeof refusal.requestSha256 !== 'string'
    || typeof refusal.code !== 'string' || typeof refusal.signature !== 'string' || !(refusal.highWater === null || typeof refusal.highWater === 'string')
    || typeof refusal.nodeFqdn !== 'string' || typeof refusal.leaseId !== 'string') return null;
  return { commandId: refusal.commandId, requestSha256: refusal.requestSha256, code: refusal.code, highWater: refusal.highWater, nodeFqdn: refusal.nodeFqdn, leaseId: refusal.leaseId, signature: refusal.signature,
    ...(refusal.nodeSignature !== undefined ? { nodeSignature: refusal.nodeSignature } : {}),
    message: typeof body.error.message === 'string' ? body.error.message.slice(0, 1000) : refusal.code };
}

/**
 * Close the lease of a dispatch that threw. A verified refusal settles it as
 * not-dispatched, and a STALE_FENCE moves the server's fence past the agent's
 * high-water so the next request can pass. Everything else stays `unknown`.
 */
async function settleFailedDispatch(admission: ResourceAdmission, actorId: string, error: unknown): Promise<void> {
  const refusal = parseAgentRefusal(error);
  const settled = await failResourceCommand(admission, refusal ?? undefined);
  if (!refusal || !settled) return;
  let code = refusal.code;
  let { message } = refusal;
  const resourceKey = admission.payload.coordination?.resourceKey;
  if (code === 'STALE_FENCE' && refusal.highWater && resourceKey) {
    try {
      const advanced = await advanceCommandFence({ nodeId: admission.nodeId, resourceKey, highWater: refusal.highWater, source: 'stale-fence-reply', actorId });
      if (advanced.status === 'rejected') ({ code, detail: message } = advanced);
    } catch (repairError) {
      console.warn(`[resource-leases] fence of ${admission.nodeId} could not be advanced: ${repairError instanceof Error ? repairError.message : String(repairError)}`);
    }
  }
  Object.assign(error as object, { certainRefusal: { code, message } satisfies CertainRefusal });
}

/** The managed command a failed mutation owned, so a caller can name it when its outcome stays unknown. */
export function managedCommandOf(error: unknown): string | undefined {
  const value = (error as { managedCommandId?: unknown } | null)?.managedCommandId;
  return typeof value === 'string' ? value : undefined;
}
function withManagedCommand(error: unknown, commandId: string): unknown {
  if (error && typeof error === 'object' && !Object.isFrozen(error))
    Object.defineProperty(error, 'managedCommandId', { value: commandId, enumerable: false, configurable: true });
  return error;
}

/** Sort an upgradeAgent failure by whether the request can have reached the agent. */
export function classifyAgentRequestError(error: unknown, dispatched: boolean): Error {
  const refused = certainRefusalOf(error);
  if (refused) return new NotDispatchedError(refused.code, refused.message, error);
  if (!dispatched) return error instanceof NotDispatchedError ? error : new NotDispatchedError(
    error instanceof HttpError ? error.code : error instanceof AgentResponseError && error.code ? error.code : isConnectError(error) ? 'AGENT_UNREACHABLE' : 'NOT_DISPATCHED', errorText(error), error);
  if (error instanceof AgentResponseError) return error;
  if (error instanceof HTTPError) return new AgentResponseError(error.response.status, agentErrorBody(error.data));
  if (error instanceof HttpError && error.code === AGENT_NOT_PRIVILEGED) return new AgentResponseError(403, { code: error.code, message: error.message });
  if (isConnectError(error)) return new NotDispatchedError('AGENT_UNREACHABLE', `agent unreachable: ${errorText(error)}`, error);
  return new DispatchOutcomeUnknownError(`no answer from the agent after the request was sent: ${errorText(error)}`, error);
}

/** Set by this client on one request it must send unsigned; the request hook removes it. Never sent. */
const UNSIGNED_REQUEST = 'x-magnus-internal-unsigned';
/** A 2.10.0 or 2.10.1 agent with a node key that this server cannot reach on its managed HTTP route. */
export const AGENT_MANAGED_HTTP_NEEDS_UPGRADE = 'AGENT_MANAGED_HTTP_NEEDS_UPGRADE';
type ManagedPing = { version?: unknown; features?: { managedMutations?: number; nodeAuth?: unknown; restrictedFileWrite?: number } };

export class NodeApiClient {
  private api: KyInstance;
  private readonly nodeToken: string;
  private readonly defaultTimeout: number;
  private readonly resourceContext?: ResourceCommandContext;
  /** The node being called: evidence it returns must be signed by this node's key (or, without one, the HMAC). */
  private readonly targetNodeId: string | undefined;

  constructor(options: NodeApiClientOptions) {
    this.nodeToken = options.nodeToken;
    this.defaultTimeout = options.timeout ?? 15_000;
    if (options.resourceNodeId) this.resourceContext = { nodeId: options.resourceNodeId,
      actorId: options.resourceActorId ?? 'system:control-api', baseUrl: options.baseUrl,
      ...(options.resourceScope ? { scope: options.resourceScope } : {}) };
    const target = { nodeId: options.nodeId ?? options.resourceNodeId, legacyToken: options.nodeToken };
    this.targetNodeId = target.nodeId;
    // Sign the exact bytes of each request for this node; see services/node-agent-auth.ts.
    const authenticate = async ({ request }: { request: Request }): Promise<void> => {
      const unsigned = request.headers.get(UNSIGNED_REQUEST);
      request.headers.delete(UNSIGNED_REQUEST);
      const body = request.body ? new Uint8Array(await request.clone().arrayBuffer()) : '';
      await prepareNodeReach();
      const headers = unsigned ? unsignedAgentAuthHeaders(target, request.method, request.url, unsigned)
        : agentAuthHeaders(target, request.method, request.url, body);
      for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
    };
    const forgetPinsOnRefusal = ({ response }: AfterResponseState): void => {
      if (response.status === 401 && target.nodeId) forgetAgentServerKeyPins(target.nodeId);
    };
    this.api = ky.create({
      prefix: `${options.baseUrl}/api/v1`,
      timeout: options.timeout ?? 15_000,
      hooks: { beforeRequest: [() => assertLiveExecution(), authenticate], afterResponse: [rejectUnprivilegedAgent, forgetPinsOnRefusal] },
    });
  }

  /**
   * The headers that make a managed HTTP request authenticate on this agent, decided before the
   * request is dispatched. Signed, except for a 2.10.0 or 2.10.1 agent with a node key, which refuses
   * every signed request on that route as its own replay (agentRefusesSignedManagedHttp): it gets
   * the shared secret alone, as compat mode allows, once a request that runs nothing has shown that
   * the agent accepts it. Throws when such an agent can accept nothing this server may send.
   */
  private async managedHttpHeaders(ping: ManagedPing | undefined): Promise<Record<string, string>> {
    if (!agentRefusesSignedManagedHttp(ping?.version, ping?.features?.nodeAuth)) return {};
    const version = String(ping?.version);
    const remedy = 'Nothing was sent. Upgrade this agent to 2.10.2 or later outside the managed path (see docs/NODE_CREDENTIALS.md).';
    if (nodeAuthMode() === 'enforce') throw new HttpError(409, AGENT_MANAGED_HTTP_NEEDS_UPGRADE,
      `Agent ${version} refuses every signed managed request as a replay, and NODE_AUTH_MODE=enforce on the server sends no unsigned one. ${remedy}`);
    // A GET of the managed route is authenticated and then answered 404 by every agent: it runs nothing.
    const probe = await this.api.get('commands/managed-http', { retry: 0, timeout: 10_000, throwHttpErrors: false,
      headers: { [UNSIGNED_REQUEST]: 'probe for an agent that refuses signed managed HTTP' } });
    await probe.body?.cancel().catch(() => undefined);
    if (probe.status === 401) throw new HttpError(409, AGENT_MANAGED_HTTP_NEEDS_UPGRADE,
      `Agent ${version} refuses every signed managed request as a replay, and it enforces its node key, so it refuses the shared secret too. ${remedy}`);
    if (probe.status !== 404 && probe.status !== 405)
      throw new Error(`Agent ${version} did not confirm unsigned managed authentication (HTTP ${probe.status}); not dispatched`);
    return { [UNSIGNED_REQUEST]: 'agent that refuses signed managed HTTP' };
  }

  /** All finite native mutations use the same central owner and node execution slot. */
  private async mutateWithEvidence<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown,
    timeout = this.defaultTimeout, commandId?: string, skillPublication?: {
      skillName: string; version: string; bundleSha256: string;
    }, requireManaged = false, dispatch?: { pingFirst?: boolean; onDispatch: () => void }, label?: string): Promise<{ response: T; evidence?: ManagedMutationEvidence }> {
    if (!this.resourceContext) throw new Error('Managed mutation requires canonical resource node identity');
    const serialized = body === undefined ? '' : JSON.stringify(body);
    const nativePath = '/' + path; const requestedTimeoutSeconds = Math.ceil(timeout / 1000);
    await assertManagedMutationReach(this.resourceContext.nodeId, method, nativePath);
    const timeoutSeconds = Math.min(3600, requestedTimeoutSeconds);
    const descriptor = nativeCompletionDescriptor(method, nativePath);
    const identity = httpIdentity(commandId ?? 'native-' + randomUUID(), method, nativePath, serialized, timeoutSeconds);
    const admission = await admitResourceCommand(label ? { ...this.resourceContext, label } : this.resourceContext, identity);
    if (!admission && requireManaged) throw new Error('This operation requires enrolled managed admission; direct node mutation is forbidden');
    if (!admission) {
      if (dispatch?.pingFirst) await this.api.get('ping', { timeout: 10_000, retry: 0 });
      dispatch?.onDispatch();
    }
    if (!admission) return { response: await this.api(path, { method,
      ...(body === undefined ? {} : { body: serialized, headers: { 'content-type': 'application/json' } }), timeout, retry: 0 }).json<T>() };
    try {
      if (!descriptor || descriptor.completionMode !== 'buffered-synchronous-http'
        || requestedTimeoutSeconds > descriptor.timeoutCeilingSeconds)
        throw new Error('This enrolled-node mutation lacks a reviewed completion boundary; not dispatched');
      if (admission.payload.coordination?.resourceKey !== nativeCompletionResourceKey(descriptor, this.resourceContext.nodeId))
        throw new Error('Native mutation resource classification differs from its lease');
      const capability = await this.api.get('ping').json<ApiResponse<ManagedPing>>();
      if (!capability.success || capability.data?.features?.managedMutations !== 1) throw new Error('Node does not support managed mutations; operation not dispatched');
      const authentication = await this.managedHttpHeaders(capability.data);
      await markResourceDispatched(admission);
      dispatch?.onDispatch();
      const managedRequest = managedHttpRequestSchema.parse({
        claim: { leaseId: admission.leaseId, nodeId: admission.nodeId, nodeFqdn: admission.nodeFqdn },
        commandId: admission.commandId, method, path: '/' + path, body: serialized,
        timeoutSeconds: identity.timeoutSeconds, coordination: admission.payload.coordination,
      });
      const envelope = await this.api.post('commands/managed-http', { retry: 0, timeout: timeout + 5000, headers: authentication,
        json: managedRequest }).json<ApiResponse<{ response: { status: number; body: string }; receipt: SignedCommandResult }>>();
      if (!envelope.success) throw new Error('Managed mutation response was unsuccessful');
      const { response } = envelope.data;
      const receipt = await this.verifiedCommandResult(envelope.data.receipt, admission.commandId);
      if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599 || typeof response.body !== 'string'
        || receipt.stdout !== httpReceiptBody(method, '/' + path, response.status, response.body)) throw new Error('Managed response body differs from signed receipt');
      await settleResourceResult(admission.commandId, receipt);
      if (response.status === 409 && skillPublication) await correlateSkillPublicationNoEffect({
        commandId: admission.commandId, requestSha256: commandRequestDigest(admission.payload),
        skillName: skillPublication.skillName, version: skillPublication.version,
        bundleSha256: skillPublication.bundleSha256, responseBody: response.body,
      });
      if (response.status >= 400) throw new AgentResponseError(response.status, agentErrorBody(response.body));
      const commandSha256 = receipt.coordination?.requestSha256;
      if (!commandSha256 || commandSha256 !== commandRequestDigest(admission.payload))
        throw new Error('Managed mutation command evidence differs');
      return { response: JSON.parse(response.body) as T, evidence: { commandId: receipt.commandId,
        commandSha256, receiptSha256: createHash('sha256').update(JSON.stringify({
          payload: commandResultSigningPayload(receipt), signature: receipt.signature,
        })).digest('hex'),
        acknowledgedAt: new Date() } };
    } catch (error) {
      await settleFailedDispatch(admission, this.resourceContext.actorId, error);
      throw withManagedCommand(error, admission.commandId);
    }
  }

  private async mutate<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, timeout = this.defaultTimeout): Promise<T> {
    return (await this.mutateWithEvidence<T>(method, path, body, timeout)).response;
  }

  /**
   * A body holding a credential never goes through the digest in mutateWithEvidence.
   * Enrolled nodes refuse it exactly as they refuse any mutation without a reviewed
   * completion boundary; other nodes receive the same direct POST as before.
   */
  private async mutateWithCredential<T>(path: string, body: object, timeout = this.defaultTimeout): Promise<T> {
    if (!this.resourceContext) throw new Error('Managed mutation requires canonical resource node identity');
    const nativePath = '/' + path;
    await assertManagedMutationReach(this.resourceContext.nodeId, 'POST', nativePath);
    if (nativeCompletionDescriptor('POST', nativePath)) throw new Error('A managed native path cannot carry an unbound credential mutation');
    const identity = credentialMutationIdentity('native-' + randomUUID(), 'POST', nativePath, Math.min(3600, Math.ceil(timeout / 1000)));
    const admission = await admitResourceCommand(this.resourceContext, identity);
    if (admission) {
      await failResourceCommand(admission);
      throw new Error('This enrolled-node mutation lacks a reviewed completion boundary; not dispatched');
    }
    return this.api(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, timeout, retry: 0 }).json<T>();
  }

  private async evidencedMutation<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown,
    commandId?: string): Promise<ManagedMutationResult<T>> {
    const result = await this.mutateWithEvidence<T>(method, path, body, this.defaultTimeout, commandId);
    if (!result.evidence) throw new Error('Managed mutation acknowledgement requires a signed managed HTTP receipt');
    return { response: result.response, evidence: result.evidence };
  }

  // ── Health ──

  async embermendCapabilities() {
    return embermendNodeCapabilitiesSchema.parse(await this.api.get('embermend/capabilities', { retry: 0 }).json<unknown>());
  }

  async embermendCanSettle(): Promise<boolean> {
    const decisions = await this.decisionCapabilities();
    return decisions.serverSignatures || (decisions.hmac && commandReconciliationKey() !== null);
  }

  /** Which signed decisions this node's agent accepts: server-key signatures (a bound node key) and/or the reconciliation HMAC. */
  async decisionCapabilities(): Promise<{ serverSignatures: boolean; hmac: boolean }> {
    const value = z.object({ success: z.literal(true), data: z.object({ features: z.object({ commandReconciliation: z.number().optional(),
      serverAuthorizations: z.number().optional() }).passthrough() }).passthrough() }).safeParse(await this.api.get('ping', { retry: 0 }).json<unknown>());
    if (!value.success) return { serverSignatures: false, hmac: false };
    return { serverSignatures: value.data.data.features.serverAuthorizations === 1, hmac: value.data.data.features.commandReconciliation === 1 };
  }

  async embermendExecute(body: EmbermendOperation, commandId: string) {
    const result = await this.mutateWithEvidence<unknown>('POST', 'embermend/action', embermendOperationSchema.parse(body), 900000, commandId, undefined, true);
    if (!result.evidence) throw new Error('Embermend requires enrolled admission and a signed receipt');
    return { response: embermendNativeResultSchema.parse(result.response), evidence: result.evidence };
  }

  async embermendResult(operationId: string, resultKey: string) {
    return embermendNativeResultSchema.parse(await this.api.get('embermend/results/' + encodeURIComponent(operationId), { searchParams: { resultKey }, retry: 0 }).json<unknown>());
  }

  async hiveSkillsTargetPosture(target:string,registryId:string):Promise<ApiResponse<HiveSkillsTargetPosture>> {
    return this.api.get('hiveskills/targets/'+encodeURIComponent(target),{searchParams:{registryId},retry:0}).json();
  }

  async syncHiveSkills(body: HiveSkillsSyncInput, commandId: string): Promise<ManagedMutationResult<{ success: boolean }>> {
    const result = await this.mutateWithEvidence<{ success: boolean }>('POST', 'hiveskills/sync', body, 120000, commandId, undefined, true);
    if (!result.evidence) throw new Error('Skills execution requires an enrolled node and signed receipt');
    return { response: result.response, evidence: result.evidence };
  }

  async securityResponseCapable(): Promise<boolean> {
    const reply = await this.api.get('ping', { timeout: 5000, retry: 0 }).json<ApiResponse<{ features?: { securityResponse?: number } }>>();
    return reply.success === true && reply.data?.features?.securityResponse === 1;
  }

  async securityResponse(body: { operation: 'execute' | 'release'; kind: 'service_restart' | 'host_isolation'; serviceName: string | null; isolationMinutes: number | null }, commandId: string): Promise<ManagedMutationResult<{ success: boolean; data: { exitCode: number } }>> {
    if (!await this.securityResponseCapable()) throw new HttpError(409, 'RESPONSE_DISABLED', 'Target has not enabled its managed response adapter');
    const result = await this.mutateWithEvidence<{ success: boolean; data: { exitCode: number } }>('POST', 'security-response', body, 120000, commandId, undefined, true);
    if (!result.evidence) throw new Error('Response requires a signed managed receipt');
    return { response: result.response, evidence: result.evidence };
  }

  async collectHealth(): Promise<ApiResponse<HealthSnapshot>> {
    return this.api.get('health/collect').json();
  }

  async softwareStatus(): Promise<z.output<typeof softwareStatusResponseSchema>> {
    try {
      return softwareStatusResponseSchema.parse(await this.api.get('health/software', { retry: 0, timeout: 5000 }).json());
    } catch (error) {
      // no-reason-needed: old agents lack this read; upstream diagnostics may quote private metadata, so return fixed guidance.
      if (error instanceof HTTPError && error.response.status === 404)
        throw new HttpError(409, 'SOFTWARE_STATUS_UNAVAILABLE', 'Update the node agent to read software metadata. No command was executed.');
      throw new HttpError(503, 'SOFTWARE_STATUS_UNAVAILABLE', 'Software metadata could not be read from this node. No command was executed.');
    }
  }

  async enableSystemUpdates(): Promise<ApiResponse<SystemUpdateInfo>> {
    return this.mutate('POST', 'health/system-updates/enable', undefined, 20 * 60_000);
  }

  // ── Commands ──

  private async verifiedCommandResult(raw: unknown, commandId: string): Promise<SignedCommandResult> {
    const parsed = commandResultSchema.safeParse(raw);
    if (!parsed.success || parsed.data.commandId !== commandId) throw new Error('Command result signature verification failed');
    const result = parsed.data;
    if (!(await nodeEvidencePolicy(this.targetNodeId)).verify('command-result', commandResultSigningPayload(result), result.nodeSignature,
      () => verifyCommandResultSignature(result, RESULT_SIGNING_SECRET, RESULT_SIGNING_PREVIOUS_SECRET)))
      throw new Error('Command result signature verification failed');
    return result;
  }

  async executeCommand(payload: CommandRequest): Promise<ApiResponse<CommandResult>> {
    // Snapshot callers' mutable objects before any asynchronous admission check.
    payload = structuredClone(payload);
    if (!this.resourceContext) throw new Error('Managed command requires canonical resource node identity');
    await assertNodeCommandReach(this.resourceContext.nodeId);
    const admission = await admitResourceCommand(this.resourceContext, payload);
    if (admission) payload = admission.payload;
    try {
      if (payload.coordination) {
        commandFenceSchema.parse(payload.coordination);
        const descriptor = commandCompletionDescriptor(payload);
        const capability = await this.api.get('ping').json<ApiResponse<{ features?: { commandFencing?: number; managedMutations?: number;
          commandCompletionRegistry?: { version?: number; sha256?: string; enabled?: number } } }>>();
        if (!capability.success || capability.data?.features?.commandFencing !== 1) throw new Error('Node does not support command fencing; command not dispatched');
        if (admission && capability.data?.features?.managedMutations !== 1) throw new Error('Node does not support sticky managed mutation admission; command not dispatched');
        if (descriptor && (capability.data?.features?.commandCompletionRegistry?.enabled !== 1
          || capability.data.features.commandCompletionRegistry.version !== COMMAND_COMPLETION_REGISTRY.version
          || capability.data.features.commandCompletionRegistry.sha256 !== COMMAND_COMPLETION_REGISTRY_SHA256))
          throw new Error('Node command completion registry differs; command not dispatched');
        if (payload.coordination.expiresAt <= Date.now()) throw new Error('Command lease expired; command not dispatched');
      }
      const timeout = (payload.timeoutSeconds + 5) * 1_000;
      // A missing POST response is uncertain. Reconcile through the receipt API;
      // never use transport retries to run an action again.
      if (admission) await markResourceDispatched(admission);
      const response = await this.api.post('commands/execute', { json: payload, timeout, retry: 0, ...(admission ? { headers: { [MANAGED_CLAIM_HEADER]: JSON.stringify({ leaseId: admission.leaseId, nodeId: admission.nodeId, nodeFqdn: admission.nodeFqdn }) } } : {}) }).json<ApiResponse<CommandResult>>();
      const result = await this.verifiedCommandResult(response?.data, payload.commandId);
      const descriptor = commandCompletionDescriptor(payload);
      if (descriptor && (result.completion?.registryVersion !== COMMAND_COMPLETION_REGISTRY.version
        || result.completion.registrySha256 !== COMMAND_COMPLETION_REGISTRY_SHA256
        || result.completion.descriptorId !== descriptor.id)) throw new Error('Command completion registry receipt differs');
      if (!descriptor && result.completion !== undefined) throw new Error('Unregistered command returned terminal registry evidence');
      if (payload.coordination ? !result.coordination
        || result.coordination.resourceKey !== payload.coordination.resourceKey
        || result.coordination.fence !== payload.coordination.fence
        || result.coordination.expiresAt !== payload.coordination.expiresAt
        || result.coordination.requestSha256 !== commandRequestDigest(payload)
        : result.coordination !== undefined) throw new Error('Command result request/fence verification failed');
      if (!response.success) throw new Error('Command execution response was unsuccessful');
      if (admission) await settleResourceResult(payload.commandId, result);
      return response;
    } catch (error) {
      if (admission) await settleFailedDispatch(admission, this.resourceContext.actorId, error);
      throw error;
    }
  }

  private async verifiedCommandReceipt(raw: unknown, commandId: string, expected?: ExpectedCommandReceipt): Promise<CommandReceipt> {
    const parsed = z.object({ commandId: z.string(), requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
      state: z.enum(['running', 'unknown', 'completed', 'reconciled']), result: z.unknown().optional(),
      reconciliation: z.unknown().optional(), coordination: commandFenceSchema.optional(),
    }).safeParse(raw);
    if (!parsed.success || parsed.data.commandId !== commandId
      || (expected && parsed.data.requestSha256 !== expected.requestSha256)) throw new Error('Invalid command receipt');
    const row = parsed.data;
    if (row.state === 'reconciled') {
      if (row.result !== undefined) throw new Error('Reconciled receipt cannot contain a result');
      const assertion = verifiedReconciliation(row.reconciliation, commandId, expected, false, this.nodeToken, this.targetNodeId);
      if (assertion.requestSha256 !== row.requestSha256
        || JSON.stringify(row.coordination ?? null) !== JSON.stringify(assertion.coordination ?? null))
        throw new Error('Reconciliation receipt request/fence binding differs');
      return { commandId, requestSha256: row.requestSha256, state: 'reconciled', reconciliation: assertion };
    }
    if (row.reconciliation !== undefined) throw new Error('Unreconciled receipt cannot contain an attestation');
    if (row.state === 'completed') {
      const result = await this.verifiedCommandResult(row.result, commandId);
      if (result.coordination && result.coordination.requestSha256 !== row.requestSha256) throw new Error('Receipt request binding differs');
      return { commandId, requestSha256: row.requestSha256, state: 'completed', result };
    }
    if (row.result !== undefined) throw new Error('Nonterminal receipt cannot contain a result');
    return { commandId, requestSha256: row.requestSha256, state: row.state };
  }

  async getCommandReceipt(commandId: string, expected?: ExpectedCommandReceipt): Promise<CommandReceipt> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(commandId)) throw new Error('Invalid command identifier');
    expected = expected ? { ...expected } : undefined;
    const response = await this.api.get(`commands/receipts/${encodeURIComponent(commandId)}`).json<ApiResponse<unknown>>();
    if (!response.success) throw new Error('Command receipt response was unsuccessful');
    const receipt = await this.verifiedCommandReceipt(response.data, commandId, expected);
    if (this.resourceContext && receipt.state === 'completed') await settleResourceResult(commandId, receipt.result);
    if (this.resourceContext && receipt.state === 'reconciled') await settleResourceReconciliation(this.resourceContext.nodeId, receipt.reconciliation);
    return receipt;
  }

  /** Submit only an already signed, explicitly reviewed assertion. This method
   * neither signs a decision, runs a command, nor retries ambiguous mutations. */
  async reconcileCommandReceipt(raw: CommandReconciliationAssertion, expected: ExpectedCommandReceipt): Promise<CommandReceipt> {
    expected = { ...expected };
    const assertion = verifiedReconciliation(raw, raw.commandId, expected, true, this.nodeToken, this.targetNodeId);
    const capability = await this.api.get('ping').json<ApiResponse<{ features?: { commandReconciliation?: number; serverAuthorizations?: number } }>>();
    // A server-signed decision needs an agent that verifies server signatures; an HMAC-only one an agent that holds the secret.
    const features = capability.success ? capability.data?.features : undefined;
    if (!(assertion.serverSignature ? features?.serverAuthorizations === 1 || (assertion.signature !== undefined && features?.commandReconciliation === 1)
      : features?.commandReconciliation === 1))
      throw new Error('Node does not support explicit command reconciliation');
    // A capability lookup may consume the assertion's remaining validity.
    verifiedReconciliation(assertion, assertion.commandId, expected, true, this.nodeToken, this.targetNodeId);
    const response = await this.api.post(`commands/receipts/${encodeURIComponent(assertion.commandId)}/reconcile`,
      { json: assertion, retry: 0 }).json<ApiResponse<unknown>>();
    if (!response.success) throw new Error('Command reconciliation response was unsuccessful');
    const receipt = await this.verifiedCommandReceipt(response.data, assertion.commandId, expected);
    if (receipt.state !== 'reconciled' || decisionIdentity(receipt.reconciliation) !== decisionIdentity(assertion))
      throw new Error('Node did not acknowledge the exact reconciliation decision');
    if (this.resourceContext) await settleResourceReconciliation(this.resourceContext.nodeId, receipt.reconciliation);
    return receipt;
  }

  // ── Cron ──

  async listCronJobs(): Promise<ApiResponse<CronJobSpec[]>> {
    return this.api.get('cron').json();
  }

  async listAllUserCronJobs(): Promise<ApiResponse<Array<CronJobSpec & { user: string }>>> {
    return this.api.get('cron/all-users').json();
  }

  async syncManagedCronJob(data: ManagedCronSpec): Promise<ManagedMutationResult<ApiResponse<ManagedCronIdentity & { staged: true; enabled: false }>>> {
    return this.evidencedMutation('POST', 'cron/managed-sync', data);
  }

  /** Pre-enrollment conversion may only stage a disabled definition and remove
   * its same-name legacy wake-up. It deliberately cannot return activation evidence. */
  async stageManagedCronForEnrollment(data: CronEnrollmentStage): Promise<ApiResponse<ManagedCronIdentity & {
    operationId: string; staged: true; enabled: false; receiptSignature: string }>> {
    return this.api.post('cron/enrollment-stage', { json: data, retry: 0 }).json();
  }

  async activateManagedCronJob(data: ManagedCronIdentity): Promise<ManagedMutationResult<ApiResponse<ManagedCronIdentity & { activated: true; enabled: true }>>> {
    return this.evidencedMutation('POST', 'cron/managed-activate', data);
  }

  async revokeManagedCronJob(data: ManagedCronIdentity): Promise<ManagedMutationResult<ApiResponse<ManagedCronIdentity & { revoked: true; enabled: false }>>> {
    return this.evidencedMutation('POST', 'cron/managed-revoke', data);
  }

  /** Signed evidence reconciliation is an enrollment control message. It does
   * not execute or mutate the observed foreign scheduler itself. */
  /**
   * A scheduler-source settlement: a reviewer's assertion (`signature`, the COMMAND_RECONCILIATION_SECRET
   * HMAC), or a decision two ADMINs approved, signed by this server for the node (`serverSignature`).
   */
  async reconcileSchedulerSource(data: Omit<SchedulerSourceSettlement, 'signature'> & { signature?: string; serverSignature?: EvidenceSignature }): Promise<ApiResponse<unknown>> {
    return this.api.post('cron/source-reconciliation', { json: data, retry: 0 }).json();
  }

  /** Whether this node's agent accepts a scheduler-source settlement signed with the server key (agent 3.0.0 and later, with a node key). */
  async acceptsServerSignedSchedulerSettlement(): Promise<boolean> {
    const value = z.object({ success: z.literal(true), data: z.object({ features: z.object({ schedulerSourceAuthorizations: z.number().optional() })
      .passthrough() }).passthrough() }).safeParse(await this.api.get('ping', { retry: 0 }).json<unknown>());
    return value.success && value.data.data.features.schedulerSourceAuthorizations === 1;
  }

  async syncCronJob(data: CronJobCreateRequest): Promise<ApiResponse<CronJobSpec>> {
    return this.mutate('POST', 'cron/sync', data);
  }

  async updateCronJob(name: string, data: CronJobUpdateRequest): Promise<ApiResponse<CronJobSpec>> {
    return this.mutate('PATCH', `cron/${encodeURIComponent(name)}`, data);
  }

  async deleteCronJob(name: string): Promise<ApiResponse<{ deleted: boolean }>> {
    return this.mutate('DELETE', `cron/${encodeURIComponent(name)}`);
  }

  // ── Files ──

  async readFile(filePath: string): Promise<ApiResponse<FileReadResponse>> {
    return this.api.get('files/read', { searchParams: { filePath } }).json();
  }

  /**
   * Write one file through the agent's restricted write: the agent checks the path (including
   * MAGNUS_AGENT_FILE_ROOTS), then makes the optional backup, then writes atomically. An agent
   * that does not advertise `features.restrictedFileWrite` 2 or later is refused before anything is
   * sent, so there is never a backup or a write the agent's path check did not judge first. From
   * level 2 the agent also applies the system-path rule to the symlink-resolved destination and
   * writes a system path only when `adminWrite` is true (the caller is an ADMIN).
   */
  async writeFile(payload: {
    filePath: string;
    content: string;
    createIfMissing?: boolean;
    backup?: boolean;
    /** True only when the user behind the write holds the ADMIN role. */
    adminWrite: boolean;
  }): Promise<ApiResponse<{ written: boolean; checksum: string; backupPath?: string | null }>> {
    const ping = await this.api.get('ping', { retry: 0, timeout: 10_000 }).json<ApiResponse<ManagedPing>>().catch(() => null);
    const level = ping?.data?.features?.restrictedFileWrite;
    if (typeof level !== 'number' || level < 2) {
      throw new NotDispatchedError('AGENT_FILE_WRITE_UNSUPPORTED',
        'This agent does not support restricted file writes (path check on the resolved destination, then backup, then atomic write); upgrade it first. Nothing was written.');
    }
    return this.mutate('POST', 'files/write', payload);
  }

  // ── Skills ──

  async listSkills(): Promise<ApiResponse<DiscoveredSkill[]>> {
    return this.api.get('skills').json();
  }

  async installSkill(payload: {
    skillName: string;
    version: string;
    downloadUrl?: string;
    checksum?: string;
  }): Promise<ApiResponse<SkillInstallation>> {
    return this.mutate('POST', 'skills/install', payload);
  }

  async publishSkillBundle(payload: {
    skillName: string;
    version: string;
    bundleSha256: string;
    bundle: {
      format: 'magnus-skill-bundle-v1';
      entries: Array<{ path: string; mode: 420 | 493; sha256: string; contentBase64: string }>;
    };
  }, commandId: string): Promise<ManagedMutationResult<ApiResponse<SkillInstallation & {
    publishedAt: string;
    bundleSha256: string;
    treeSha256: string;
    commandId: string;
    requestSha256: string;
  }>>> {
    const result = await this.mutateWithEvidence<ApiResponse<SkillInstallation & {
      publishedAt: string; bundleSha256: string; treeSha256: string; commandId: string; requestSha256: string;
    }>>('POST', 'skills/install', payload, this.defaultTimeout, commandId, payload);
    if (!result.evidence) throw new Error('Managed skill publication acknowledgement requires a signed receipt');
    return { response: result.response, evidence: result.evidence };
  }

  /** Ask the node to recover only the retained result of the exact previously
   * dispatched skill publication. The node's recovery-claim path cannot invoke
   * the skill handler or create a new effect. */
  async recoverSkillBundle(payload: {
    skillName: string;
    version: string;
    bundleSha256: string;
    bundle: {
      format: 'magnus-skill-bundle-v1';
      entries: Array<{ path: string; mode: 420 | 493; sha256: string; contentBase64: string }>;
    };
  }, ownership: { leaseId: string; commandId: string; nodeId: string; nodeFqdn: string;
    requestSha256: string; timeoutSeconds: number; coordination: z.infer<typeof commandFenceSchema> }): Promise<ManagedMutationResult<ApiResponse<SkillInstallation & {
      publishedAt: string; bundleSha256: string; treeSha256: string; commandId: string; requestSha256: string;
    }>>> {
    if (!this.resourceContext || this.resourceContext.nodeId !== ownership.nodeId)
      throw new Error('Skill recovery target differs from canonical node identity');
    const serialized = JSON.stringify(payload);
    const identity = { ...httpIdentity(ownership.commandId, 'POST', '/skills/install', serialized, ownership.timeoutSeconds),
      coordination: ownership.coordination };
    if (commandRequestDigest(identity) !== ownership.requestSha256)
      throw new Error('Skill recovery request differs from retained workflow identity');
    const managedRequest = managedHttpRequestSchema.parse({
      claim: { leaseId: ownership.leaseId, nodeId: ownership.nodeId, nodeFqdn: ownership.nodeFqdn },
      commandId: ownership.commandId, method: 'POST', path: '/skills/install', body: serialized,
      timeoutSeconds: ownership.timeoutSeconds, coordination: ownership.coordination, recoveryOnly: true,
    });
    // Only to pick the authentication; an agent whose ping does not answer gets the usual signed request.
    const ping = await this.api.get('ping', { retry: 0, timeout: 10_000 }).json<ApiResponse<ManagedPing>>().catch(() => null);
    const authentication = await this.managedHttpHeaders(ping?.success ? ping.data : undefined);
    const envelope = await this.api.post('commands/managed-http', { retry: 0,
      timeout: Math.max(this.defaultTimeout, ownership.timeoutSeconds * 1000) + 5000, headers: authentication,
      json: managedRequest }).json<ApiResponse<{ response: { status: number; body: string }; receipt: SignedCommandResult }>>();
    if (!envelope.success) throw new Error('Skill publication recovery response was unsuccessful');
    const receipt = await this.verifiedCommandResult(envelope.data.receipt, ownership.commandId);
    const response = envelope.data.response;
    if (!Number.isInteger(response.status) || typeof response.body !== 'string'
      || receipt.coordination?.requestSha256 !== ownership.requestSha256
      || receipt.stdout !== httpReceiptBody('POST', '/skills/install', response.status, response.body))
      throw new Error('Recovered skill publication differs from its signed workflow receipt');
    await settleResourceResult(ownership.commandId, receipt);
    if (response.status === 409) {
      await correlateSkillPublicationNoEffect({ commandId: ownership.commandId,
        requestSha256: ownership.requestSha256, skillName: payload.skillName, version: payload.version,
        bundleSha256: payload.bundleSha256, responseBody: response.body });
      throw new Error('Skill publication recovery proved that no effect was committed');
    }
    if (response.status >= 400) throw new Error(`Skill publication recovery completed with HTTP ${response.status}`);
    return { response: JSON.parse(response.body) as ApiResponse<SkillInstallation & {
      publishedAt: string; bundleSha256: string; treeSha256: string; commandId: string; requestSha256: string;
    }>, evidence: { commandId: ownership.commandId, commandSha256: ownership.requestSha256,
      receiptSha256: createHash('sha256').update(JSON.stringify({
        payload: commandResultSigningPayload(receipt), signature: receipt.signature,
      })).digest('hex'), acknowledgedAt: new Date() } };
  }

  async removeSkill(skillName: string): Promise<ApiResponse<{ removed: boolean }>> {
    return this.mutate('DELETE', `skills/${encodeURIComponent(skillName)}`);
  }

  // ── Agent self-upgrade ──

  /** Stage an exact agent version; the agent restarts into it through its launcher. */
  async upgradeAgent(request: { version: string; integrity: string; requestId: string; packageName: string; majorAuthorization?: { expiresAt: number; serverSignature: unknown } }): Promise<ApiResponse<{
    accepted: boolean; from: string; to: string; integrity: string; requestId: string; restartInSeconds: number;
  }>> {
    // Every failure is typed: NotDispatchedError (node untouched), AgentResponseError
    // (the agent answered with an error) or DispatchOutcomeUnknownError (sent, no answer).
    let dispatched = false;
    try {
      return (await this.mutateWithEvidence<ApiResponse<{ accepted: boolean; from: string; to: string; integrity: string; requestId: string;
        restartInSeconds: number }>>('POST', 'agent-upgrade', request, 15 * 60_000,
      // A stable command id lets an operator find (and reconcile) the lease of a request whose reply was lost.
      /^[a-zA-Z0-9._-]{1,100}$/.test(request.requestId) ? `agent-upgrade-${request.requestId}` : undefined, undefined, false,
      { pingFirst: true, onDispatch: () => { dispatched = true; } })).response;
    } catch (error) {
      throw classifyAgentRequestError(error, dispatched);
    }
  }

  /**
   * The agent's read-only upgrade report: its GET needs no lease or claim.
   * `unavailable` is an agent older than 1.1.8 (404) or a report that does not
   * parse; neither says anything against the node.
   */
  async getUpgradePreflight(query: { target?: string; engines?: string | null; nonce?: string }, timeoutMs = 5_000): Promise<
    { status: 'ok'; report: AgentUpgradePreflight } | { status: 'unavailable'; detail: string } | { status: 'unreachable'; detail: string }> {
    let body: ApiResponse<unknown>;
    try {
      body = await this.api.get('agent-upgrade/preflight', { timeout: timeoutMs, retry: 0,
        searchParams: { ...(query.target ? { target: query.target } : {}), ...(query.engines ? { engines: query.engines } : {}), ...(query.nonce ? { nonce: query.nonce } : {}) } }).json<ApiResponse<unknown>>();
    } catch (error) {
      if (error instanceof HTTPError && error.response.status === 404) return { status: 'unavailable', detail: 'this agent has no preflight check' };
      if (error instanceof SyntaxError) return { status: 'unavailable', detail: 'the preflight answer is not JSON' };
      return { status: 'unreachable', detail: errorText(error) };
    }
    const parsed = agentUpgradePreflightSchema.safeParse(body?.data);
    return parsed.success ? { status: 'ok', report: parsed.data } : { status: 'unavailable', detail: 'the preflight answer does not parse' };
  }

  /** Signed account of what the agent's ledger holds for a command; null from an agent without this route. */
  async getCommandTrace(commandId: string, nonce: string, resourceKey: string, timeoutMs = 5_000): Promise<CommandAbsence | null> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(commandId)) throw new Error('Invalid command identifier');
    try {
      const response = await this.api.get(`commands/receipts/${encodeURIComponent(commandId)}/trace`, { timeout: timeoutMs, retry: 0, searchParams: { nonce, resourceKey } }).json<ApiResponse<CommandAbsence>>();
      return response.success ? response.data : null;
    } catch (error) {
      if (error instanceof HTTPError && error.response.status === 404) return null;
      throw error;
    }
  }

  // ── Ping ──

  async ping(): Promise<ApiResponse<{ ok: boolean; version: string }>> {
    return this.api.get('ping').json();
  }

  // ── Hermes Agent runtime ──

  async getHermesState(payload: { hermesHome?: string; hermesBin?: string } = {}): Promise<ApiResponse<HermesNodeState>> {
    return this.api.get('hermes/state', { searchParams: payload }).json();
  }

  async installHermes(payload: {
    hermesHome?: string;
    hermesBin?: string;
    skipBrowser?: boolean;
    configuration?: HermesManagedConfiguration;
  }): Promise<ApiResponse<{ state: HermesNodeState; warnings: string[]; output: string }>> {
    return this.mutate('POST', 'hermes/install', payload, 20 * 60_000);
  }

  async configureHermes(payload: {
    hermesHome?: string;
    hermesBin?: string;
    configuration: HermesManagedConfiguration;
  }): Promise<ApiResponse<{ state: HermesNodeState; warnings: string[] }>> {
    return this.mutate('POST', 'hermes/configure', payload, 60_000);
  }

  async updateHermes(payload: {
    hermesHome?: string;
    hermesBin?: string;
    checkOnly?: boolean;
    backup?: boolean;
    configuration?: HermesManagedConfiguration;
  }): Promise<ApiResponse<{ state: HermesNodeState; warnings: string[]; output: string }>> {
    return this.mutate('POST', 'hermes/update', payload, 20 * 60_000);
  }

  async uninstallHermes(payload: {
    hermesHome?: string;
    hermesBin?: string;
    confirm: true;
    keepConfiguration?: boolean;
  }): Promise<ApiResponse<{ state: HermesNodeState; output: string }>> {
    return this.mutate('POST', 'hermes/uninstall', payload, 5 * 60_000);
  }

  // ── Codex CLI and ChatGPT OAuth ──

  async getCodexState(refreshLatest = false): Promise<ApiResponse<CodexNodeState>> {
    return this.api.get('codex/state', { searchParams: { refreshLatest }, timeout: 35_000 }).json();
  }

  // ── Ardent node-local runtime ──

  async getArdentState(timeoutMs = 15_000): Promise<ApiResponse<ArdentNodeState>> {
    return this.api.get('ardent/state', { timeout: timeoutMs, retry: 0 }).json();
  }

  /** `headers` carries only request attribution (x-request-id, traceparent, x-hive-execution), which the agent passes on. */
  async getArdentProfileResource<T>(profile: string, resource: string, query?: Record<string, string>, headers?: Record<string, string>): Promise<T> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !/^[A-Za-z0-9_/-]{1,120}$/.test(resource)) throw new Error('Invalid Ardent profile resource');
    return this.api.get(`ardent/profiles/${profile}/api/${resource}`, { ...(query ? { searchParams: query } : {}),
      ...(headers && Object.keys(headers).length ? { headers: ardentTraceHeaders(name => headers[name]) } : {}), timeout: 15_000 }).json<T>();
  }

  /** A bounded profile read answered as text, such as Ardent's OpenMetrics `metrics` (the agent caps it at 2 MiB). */
  async getArdentProfileText(profile: string, resource: 'metrics', headers?: Record<string, string>): Promise<{ contentType: string; text: string }> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || resource !== 'metrics') throw new Error('Invalid Ardent profile resource');
    const response = await this.api.get(`ardent/profiles/${profile}/api/${resource}`, {
      ...(headers && Object.keys(headers).length ? { headers: ardentTraceHeaders(name => headers[name]) } : {}), timeout: 15_000 });
    return { contentType: response.headers.get('content-type') ?? 'text/plain', text: await response.text() };
  }

  /**
   * Open an unbuffered byte stream from the agent: a task's SSE events
   * (`tasks/<id>/stream`), an artifact's bytes (`artifacts/<sha256>`) or its transfer v2
   * content (`artifacts/<sha256>/content`, with Range and If-Range). There is
   * no overall timeout; the agent ends idle streams and caps artifact size.
   * Error statuses are returned, not thrown, so the caller maps them.
   */
  async streamArdentProfileResource(profile: string, resource: string, options: { after?: string; lastEventId?: string; signal?: AbortSignal;
    range?: string; ifRange?: string; headers?: Record<string, string> } = {}): Promise<Response> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !/^(?:tasks\/[0-9a-f-]{36}\/stream|artifacts\/[a-f0-9]{64}(?:\/content)?)$/.test(resource)) throw new Error('Invalid Ardent stream target');
    if ((options.after !== undefined && !/^\d{1,15}$/.test(options.after)) || (options.lastEventId !== undefined && !/^\d{1,15}$/.test(options.lastEventId)))
      throw new Error('Invalid Ardent stream cursor');
    if ((options.range !== undefined && !ARDENT_RANGE_PATTERN.test(options.range)) || (options.ifRange !== undefined && !ARDENT_IF_RANGE_PATTERN.test(options.ifRange)))
      throw new Error('Invalid Ardent content range');
    const headers: Record<string, string> = {
      ...(options.headers ? ardentTraceHeaders(name => options.headers?.[name]) : {}),
      ...(options.lastEventId !== undefined ? { 'Last-Event-ID': options.lastEventId } : {}),
      ...(options.range !== undefined ? { Range: options.range } : {}),
      ...(options.ifRange !== undefined ? { 'If-Range': options.ifRange } : {}),
    };
    return this.api.get(`ardent/profiles/${profile}/api/${resource}`, {
      ...(options.after !== undefined ? { searchParams: { after: options.after } } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      timeout: false, retry: 0, throwHttpErrors: false,
    });
  }

  /**
   * The agent's Ardent Studio bridge level from its ping features: 0 without the
   * bridge, 1 for sessions, task streams and streamed artifacts, 2 for missions,
   * pause and resume, previews, development history and artifact manifests.
   */
  async ardentStudioLevel(): Promise<number> {
    const reply = await this.api.get('ping', { timeout: 5000, retry: 0 }).json<ApiResponse<{ features?: { studio?: unknown } }>>();
    const level = reply.success === true ? reply.data?.features?.studio : undefined;
    return typeof level === 'number' && Number.isSafeInteger(level) && level > 0 ? level : 0;
  }

  /**
   * `extras` are top-level fields only node agents at studio level 4 accept: an execution context for the
   * submit actions and the caller's request ID and trace, which a managed dispatch cannot carry as headers.
   */
  async performArdentAction<T>(profile: string, action: string, target?: string, body?: unknown,
    extras?: { execution?: unknown; trace?: { request_id?: string; traceparent?: string } }): Promise<T> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !/^[a-z-]{1,32}$/.test(action)
      || (target !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(target))) throw new Error('Invalid Ardent action target');
    // lucent-strategy waits for Lucent's model screen (the node agent allows Ardent 45 seconds).
    const timeout = action === 'package-install' ? 600_000 : action.startsWith('service-') || action === 'skill-install' ? 115_000 : action === 'lucent-strategy' ? 60_000 : 45_000;
    const trace = extras?.trace && Object.keys(extras.trace).length ? extras.trace : undefined;
    return (await this.mutateWithEvidence<T>('POST', 'ardent/action', { profile, action, ...(target ? { target } : {}), body: body ?? {},
      ...(extras?.execution !== undefined ? { execution: extras.execution } : {}), ...(trace ? { trace } : {}) }, timeout,
      undefined, undefined, true, undefined, `ardent:${profile}:${action}`)).response;
  }

  async getArdentContextRelease(profile: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new Error('Invalid Ardent context profile');
    return this.api.get(`ardent/profiles/${profile}/context`, { timeout: 15000, retry: 0 }).json();
  }

  /** The HiveSkills receipts of a profile's Magnus-installed skills (agents that predate it answer 404). */
  async getArdentSkillReceipts(profile: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new Error('Invalid Ardent profile');
    return this.api.get(`ardent/profiles/${profile}/skill-receipts`, { timeout: 15000, retry: 0 }).json();
  }

  async getArdentContextAdoption(profile: string, releaseId: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !/^[a-f0-9-]{36}$/i.test(releaseId)) throw new Error('Invalid context adoption journal target');
    return this.api.get(`ardent/profiles/${profile}/context/${releaseId}`, { timeout: 15000, retry: 0 }).json();
  }

  async performArdentContextAction<T>(profile: string, action: string, body: unknown): Promise<ManagedMutationResult<T>> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !['context-stage', 'context-adopt', 'context-rollback'].includes(action))
      throw new Error('Invalid context adoption action');
    const input = ArdentContextAdoptionInputSchema.parse(body);
    const result = await this.mutateWithEvidence<T>('POST', 'ardent/action', { profile, action, body: input }, 850000, undefined, undefined, true, undefined, `ardent:${profile}:${action}`);
    if (!result.evidence) throw new Error('Context adoption requires a signed managed mutation receipt');
    return { response: result.response, evidence: result.evidence };
  }

  async updateCodex(): Promise<ApiResponse<CodexNodeState>> {
    return this.mutate('POST', 'codex/update', undefined, 15 * 60_000);
  }

  async logoutCodex(): Promise<ApiResponse<CodexNodeState>> {
    return this.mutate('POST', 'codex/logout', undefined, 35_000);
  }

  async startCodexDeviceAuth(): Promise<ApiResponse<CodexDeviceAuthSession>> {
    return this.mutate('POST', 'codex/device-auth', undefined, 35_000);
  }

  async getCodexDeviceAuth(id: string): Promise<ApiResponse<CodexDeviceAuthSession>> {
    return this.api.get(`codex/device-auth/${encodeURIComponent(id)}`).json();
  }

  async cancelCodexDeviceAuth(id: string): Promise<ApiResponse<CodexDeviceAuthSession>> {
    return this.mutate('POST', `codex/device-auth/${encodeURIComponent(id)}/cancel`);
  }

  // ── User management ──

  async listUsers(): Promise<ApiResponse<string[]>> {
    return this.api.get('users').json();
  }

  async provisionUser(payload: {
    username: string;
    password: string;
    group?: string;
  }): Promise<ApiResponse<{ username: string; group: string }>> {
    return this.mutateWithCredential('users/provision', payload);
  }

  async changeUserPassword(payload: {
    username: string;
    password: string;
  }): Promise<ApiResponse<{ username: string }>> {
    return this.mutateWithCredential('users/change-password', payload);
  }
}
