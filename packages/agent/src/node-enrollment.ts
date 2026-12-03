/**
 * How this agent gets and keeps its own node key (see docs/NODE_CREDENTIALS.md in the repository).
 *
 *   - An agent without a bound key asks the Control API to bind one, authenticated by the shared
 *     node secret (the legacy upgrade). It does so only after a heartbeat acknowledgement shows the
 *     server supports node credentials, and never while a self-upgrade is on trial: a version the
 *     launcher may still revert must not close the node to the shared secret.
 *   - `magnus-agent enroll --token` binds a key with a one-time token instead.
 *   - Nothing here needs an operator on the host; every failure is retried with a backoff.
 */
import { createHash } from 'node:crypto';
import { CONTROL_API_URL, HOST_FQDN, NODE_MANAGER_SECRET } from './env.js';
import { nodeApiFetch, nodeAuthDeprecationWarning, nodeAuthMode, nodeAuthNow, noteControlApiResponse, onControlApiStatus } from './node-auth.js';
import { boundNodeIdentity, ensureNodeKey, loadNodeIdentity, nodeIdentityBroken, replaceNodeIdentity, saveNodeBinding, savePinnedServerKeys, saveServerEvidenceSupport, type NodeBinding,
  type PinnedServerKey } from './security/node-identity.js';
import { generateSigningKey, keyFingerprint, keyIdOfSpki, privateKeyFromPem, signEnrollmentProof } from './security/node-request-auth.js';
import { controlApiFetch } from './tls.js';
import { trialOf } from './upgrade/self-upgrade.js';
import { logger } from './utils/logger.js';
import { AGENT_VERSION } from './version.js';

const base = (): string => CONTROL_API_URL.replace(/\/+$/, '');
const fqdn = (): string => HOST_FQDN.trim().toLowerCase();

export interface HeartbeatNodeAuth { supported?: boolean | undefined; mode?: string | undefined; method?: string | undefined; problem?: string | undefined;
  /** 1: the server verifies evidence signed with the node key. */
  evidence?: number | undefined;
  /** The server keys to pin (3.0.0 servers): a staged next key appears here before the server signs with it. */
  serverKeyIds?: string[] | undefined }
export type UpgradeOutcome =
  | { state: 'bound'; nodeId: string }
  | { state: 'retry'; reason: string; retryInMs: number };

const MINUTE = 60_000;
let nextAttemptAt = 0;
let failures = 0;
let inFlight = false;
let lastLogged = '';
let lastPinRefreshAt = 0;

/** Pin order: the key the server signs with (and the audience this agent signs for) first, then a staged next key, then a replaced one. */
const PIN_RANK: Record<string, number> = { active: 0, next: 1, previous: 2 };
function pinnedKeys(value: unknown): PinnedServerKey[] {
  if (!Array.isArray(value)) return [];
  const keys = value.flatMap((entry: { publicKey?: unknown; status?: unknown }) => {
    try {
      // A status this agent does not know (for example `retired`) is never pinned.
      const rank = PIN_RANK[typeof entry?.status === 'string' ? entry.status : 'active'];
      return typeof entry?.publicKey === 'string' && rank !== undefined ? [{ keyId: keyIdOfSpki(entry.publicKey), publicKey: entry.publicKey, rank }] : [];
    } catch { return []; }
  });
  return keys.sort((a, b) => a.rank - b.rank).slice(0, 4).map(({ keyId, publicKey }) => ({ keyId, publicKey }));
}

interface BindingReply { nodeId?: unknown; keyId?: unknown; serverKeys?: unknown }
async function readReply(response: Response): Promise<{ data?: BindingReply; error?: { code?: string; message?: string } }> {
  try {
    const text = await response.text();
    return text.length > 65_536 ? {} : JSON.parse(text) as { data?: BindingReply; error?: { code?: string; message?: string } };
  } catch { return {}; }
}

function bindingFrom(reply: BindingReply | undefined, keyId: string, origin: NodeBinding['origin']): NodeBinding | null {
  const serverKeys = pinnedKeys(reply?.serverKeys);
  if (typeof reply?.nodeId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reply.nodeId) || reply.keyId !== keyId || serverKeys.length === 0) return null;
  return { version: 1, nodeId: reply.nodeId, keyId, serverKeys, origin, boundAt: new Date().toISOString() };
}

function logOnce(level: 'info' | 'warn' | 'error', message: string): void {
  if (message === lastLogged) return;
  lastLogged = message;
  logger[level](message);
}

/** Ask the Control API to bind this node's key, authenticated by the shared node secret. */
export async function attemptLegacyUpgrade(): Promise<UpgradeOutcome> {
  let identity;
  try { identity = ensureNodeKey(); }
  catch (error) {
    logOnce('warn', `Node key could not be created or read (${error instanceof Error ? error.message : String(error)}); staying on the shared node secret`);
    return { state: 'retry', reason: 'KEY_UNAVAILABLE', retryInMs: 30 * MINUTE };
  }
  // The name exactly as heartbeats report it, so the server finds the same inventory node.
  const body = JSON.stringify({ fqdn: HOST_FQDN.trim(), publicKey: identity.publicKey,
    proof: signEnrollmentProof(identity.privateKey, { purpose: 'legacy-upgrade', publicKey: identity.publicKey, fqdn: fqdn(), binding: '-' }, nodeAuthNow()) });
  let response: Response;
  try {
    response = await controlApiFetch(`${base()}/api/v1/node-enrollment/legacy-upgrade`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-node-token': NODE_MANAGER_SECRET }, body });
  } catch (error) {
    return { state: 'retry', reason: `UNREACHABLE: ${error instanceof Error ? error.message : String(error)}`, retryInMs: Math.min(MINUTE * 2 ** failures, 30 * MINUTE) };
  }
  noteControlApiResponse(response);
  const reply = await readReply(response);
  const code = reply.error?.code ?? `HTTP_${response.status}`;
  if (response.status === 200) {
    const binding = bindingFrom(reply.data, identity.keyId, 'legacy-upgrade');
    if (!binding) return { state: 'retry', reason: 'INVALID_REPLY', retryInMs: 10 * MINUTE };
    saveNodeBinding(binding);
    logger.info(`Node key bound: this agent is node ${binding.nodeId} with key ${keyFingerprint(identity.keyId)}; pinned server key ${keyFingerprint(binding.serverKeys[0]!.keyId)}. Requests to the Control API are now signed.`);
    return { state: 'bound', nodeId: binding.nodeId };
  }
  if (response.status === 409) {
    logOnce('error', `Node key NOT bound (${code}): the Control API already holds a different key for this node, or this key for another node. `
      + 'If this host is the genuine node, an administrator must revoke or reset the node\'s credentials, or issue an enrollment token for `magnus-agent enroll --token`. Until then this agent is refused.');
    return { state: 'retry', reason: code, retryInMs: 60 * MINUTE };
  }
  if (response.status === 404) {
    // An older server has no such route; a newer one does not know this node yet (its first heartbeat adds it).
    logOnce('info', `Node key not bound yet (${code}); retrying later`);
    return { state: 'retry', reason: code, retryInMs: Math.min(5 * MINUTE * 2 ** failures, 60 * MINUTE) };
  }
  if (response.status === 403) {
    logOnce('warn', `Node key not bound (${code}): the Control API sees this agent at an address other than the one recorded for the node. An administrator can repair the node's address or issue an enrollment token.`);
    return { state: 'retry', reason: code, retryInMs: 60 * MINUTE };
  }
  if (response.status === 410) {
    logOnce('warn', `Node key not bound (${code}): the automatic upgrade of existing nodes is closed. An administrator must issue an enrollment token for \`magnus-agent enroll --token\`.`);
    return { state: 'retry', reason: code, retryInMs: 6 * 60 * MINUTE };
  }
  if (code === 'NODE_AUTH_SKEW') return { state: 'retry', reason: code, retryInMs: 30_000 };
  logOnce('warn', `Node key not bound (${code}); retrying later`);
  return { state: 'retry', reason: code, retryInMs: Math.min(MINUTE * 2 ** failures, 30 * MINUTE) };
}

/**
 * Drive the migration from heartbeat acknowledgements. `nodeAuth` is absent from a server older
 * than node credentials, which leaves this agent on the shared secret until the server is upgraded.
 */
export function onHeartbeatAcknowledged(nodeAuth: HeartbeatNodeAuth | undefined, now = Date.now()): void {
  // Sign evidence with the node key only for a server that verifies it; a server downgrade turns it off again.
  try { saveServerEvidenceSupport(nodeAuth?.evidence === 1); }
  catch (error) { logger.warn(`Could not record whether the server verifies node evidence: ${error instanceof Error ? error.message : String(error)}`); }
  // Server-key rotation: pin a staged key before the server signs with it, sign for the promoted one
  // (the server lists the key it signs with first), and drop a retired one.
  const pinned = boundNodeIdentity()?.binding.serverKeys.map(key => key.keyId);
  if (pinned && Array.isArray(nodeAuth?.serverKeyIds) && nodeAuth.serverKeyIds.length > 0
    && JSON.stringify(nodeAuth.serverKeyIds.slice(0, 4)) !== JSON.stringify(pinned))
    void refreshPinnedServerKeys(MINUTE, now);
  if (!nodeAuth?.supported || inFlight || now < nextAttemptAt) return;
  let bound = false;
  try { bound = Boolean(loadNodeIdentity()?.binding); }
  catch { return; }
  // Bound and accepted by signature: nothing to do. Bound but the server does not know the key
  // (its records were restored, or the node was re-created): bind again with the same key.
  if (bound && !(nodeAuth.method === 'legacy' && nodeAuth.problem === 'UNKNOWN_KEY')) { failures = 0; return; }
  if (nodeAuth.mode === 'enforce' && !bound) return;
  // A node that was bound and lost the use of its identity is not bound again with the shared secret.
  if (!bound && nodeIdentityBroken()) {
    logOnce('error', 'This node was bound to a node key that is now missing or unusable. It is not bound again with the shared node secret: '
      + 'repair the identity directory, or enroll the node again with `magnus-agent enroll --token-file -`. `magnus-agent identity reset` removes the identity on purpose.');
    return;
  }
  // Without the shared secret there is nothing to bind with: this agent waits for `magnus-agent enroll --token`.
  if (!NODE_MANAGER_SECRET) return;
  if (trialOf(AGENT_VERSION) !== null) return;
  inFlight = true;
  void attemptLegacyUpgrade().then(outcome => {
    if (outcome.state === 'bound') { failures = 0; nextAttemptAt = 0; lastLogged = ''; return; }
    failures += 1;
    nextAttemptAt = Date.now() + outcome.retryInMs;
  }).catch((error: unknown) => {
    failures += 1;
    nextAttemptAt = Date.now() + 10 * MINUTE;
    logger.warn(`Node key binding failed: ${error instanceof Error ? error.message : String(error)}`);
  }).finally(() => { inFlight = false; });
}

const pinChangeListeners = new Set<() => void>();
/**
 * Called after this agent pinned other server keys. The heartbeat loop uses it to send a refused
 * heartbeat again at once, signed for the key the Control API uses now. Returns the unsubscribe.
 */
export function onPinnedServerKeysChanged(listener: () => void): () => void {
  pinChangeListeners.add(listener);
  return () => { pinChangeListeners.delete(listener); };
}

/**
 * Read the server keys again and pin them. Throttled. Called only from this agent's own exchanges
 * with the Control API (start, a heartbeat reply that lists other keys, a refused request of its
 * own), never because of a request that arrived from the network: a peer that cannot sign with a
 * pinned key must not be able to make the agent replace its pins.
 */
export async function refreshPinnedServerKeys(minIntervalMs = MINUTE, now = Date.now()): Promise<boolean> {
  if (now - lastPinRefreshAt < minIntervalMs) return false;
  lastPinRefreshAt = now;
  try {
    const response = await controlApiFetch(`${base()}/api/v1/node-enrollment/server-key`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    noteControlApiResponse(response);
    if (response.status !== 200) return false;
    const keys = pinnedKeys(((await readReply(response)).data as { keys?: unknown } | undefined)?.keys);
    const current = loadNodeIdentity(0)?.binding;
    if (!current || keys.length === 0 || JSON.stringify(keys) === JSON.stringify(current.serverKeys)) return false;
    savePinnedServerKeys(keys);
    logger.warn(`Pinned server key changed: now ${keys.map(key => keyFingerprint(key.keyId)).join(', ')} (was ${current.serverKeys.map(key => keyFingerprint(key.keyId)).join(', ')})`);
    for (const listener of pinChangeListeners) {
      try { listener(); } catch { /* a listener must not undo the pin */ }
    }
    return true;
  } catch (error) {
    logger.debug(`Server keys could not be refreshed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Keep the pinned server keys current: once at start, and whenever the Control API refuses one of
 * this agent's own requests. That refusal is how an agent that missed a promotion finds out: it
 * still signs for the replaced key, which the Control API stops accepting once that key is
 * retired, so it gets no heartbeat reply that could name the new keys. One read a minute at most,
 * like the read a heartbeat reply asks for. Binding itself is driven by heartbeat acknowledgements.
 */
export function startNodeIdentityMaintenance(): void {
  onControlApiStatus(status => { if (status === 401 && boundNodeIdentity()) void refreshPinnedServerKeys(MINUTE); });
  const identity = boundNodeIdentity();
  if (identity) {
    logger.info(`Node identity: node ${identity.binding.nodeId}, key ${keyFingerprint(identity.keyId)}`);
    void refreshPinnedServerKeys(0);
  } else if (nodeIdentityBroken()) logger.error('Node identity: this node was bound to a node key that is now missing or unusable. The agent accepts no request and sends no shared secret '
    + 'until the identity directory is repaired or the node is enrolled again (`magnus-agent enroll --token-file -`); `magnus-agent identity reset` removes the identity on purpose');
  else if (NODE_MANAGER_SECRET) logger.info('Node identity: none yet; using the shared node secret until the Control API binds a node key');
  else logger.warn('Node identity: none, and no shared node secret: the Control API refuses this agent until it is enrolled with '
    + '`magnus-agent enroll --token-file -` and a one-time token (POST /api/v1/nodes/<nodeId>/enrollment-token on the server)');
  const deprecation = nodeAuthDeprecationWarning();
  if (deprecation) logger.warn(`DEPRECATED: ${deprecation}`);
  else if (nodeAuthMode() === 'enforce' && !identity)
    logger.info('NODE_AUTH_MODE=enforce takes effect once this node has a bound key; until then the agent works as in compat');
}

/** `magnus-agent enroll --token`: bind a new key with a one-time token from an administrator. */
export async function enrollWithToken(token: string): Promise<{ ok: true; nodeId: string; keyFingerprint: string; serverKeyFingerprint: string } | { ok: false; reason: string }> {
  if (!/^mne_[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, reason: 'the token is not an enrollment token (mne_...)' };
  // Always a new key: the token replaces whatever key the node had.
  const key = generateSigningKey();
  const privateKey = privateKeyFromPem(key.privateKeyPem);
  const body = JSON.stringify({ token, fqdn: fqdn(), publicKey: key.publicKey, proof: signEnrollmentProof(privateKey,
    { purpose: 'enroll', publicKey: key.publicKey, fqdn: fqdn(), binding: createHash('sha256').update(token).digest('hex') }) });
  const send = () => controlApiFetch(`${base()}/api/v1/node-enrollment/enroll`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' }, body });
  let response: Response;
  try { response = await send(); }
  catch (error) { return { ok: false, reason: `the Control API is unreachable: ${error instanceof Error ? error.message : String(error)}` }; }
  const reply = await readReply(response);
  if (response.status !== 200) return { ok: false, reason: `${reply.error?.code ?? `HTTP ${response.status}`}: ${reply.error?.message ?? 'enrollment refused'}` };
  const binding = bindingFrom(reply.data, key.keyId, 'enrollment-token');
  if (!binding) return { ok: false, reason: 'the Control API reply is not a valid binding' };
  replaceNodeIdentity(key.privateKeyPem, binding);
  return { ok: true, nodeId: binding.nodeId, keyFingerprint: keyFingerprint(key.keyId), serverKeyFingerprint: keyFingerprint(binding.serverKeys[0]!.keyId) };
}

/** `magnus-agent identity rotate`: replace the bound key, signed with the key it replaces. */
export async function rotateNodeKey(): Promise<{ ok: true; keyFingerprint: string; retiresAt: string } | { ok: false; reason: string }> {
  const current = loadNodeIdentity(0);
  if (!current?.binding) return { ok: false, reason: 'this agent has no bound node key to rotate' };
  const key = generateSigningKey();
  const body = JSON.stringify({ fqdn: fqdn(), publicKey: key.publicKey, proof: signEnrollmentProof(privateKeyFromPem(key.privateKeyPem),
    { purpose: 'rotate', publicKey: key.publicKey, fqdn: fqdn(), binding: current.binding.nodeId }) });
  let response: Response;
  try {
    response = await nodeApiFetch(`${base()}/api/v1/node-enrollment/rotate`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json' }, body });
  } catch (error) { return { ok: false, reason: `the Control API is unreachable: ${error instanceof Error ? error.message : String(error)}` }; }
  const reply = await readReply(response);
  if (response.status !== 200) return { ok: false, reason: `${reply.error?.code ?? `HTTP ${response.status}`}: ${reply.error?.message ?? 'rotation refused'}` };
  const binding = bindingFrom(reply.data, key.keyId, 'rotation');
  if (!binding || binding.nodeId !== current.binding.nodeId) return { ok: false, reason: 'the Control API reply is not a valid binding' };
  replaceNodeIdentity(key.privateKeyPem, binding);
  return { ok: true, keyFingerprint: keyFingerprint(key.keyId), retiresAt: String((reply.data as { retiresAt?: unknown }).retiresAt ?? '') };
}

/** What `magnus-agent identity show` prints. Fingerprints only. */
export function describeNodeIdentity(): { state: 'none' | 'unbound' | 'bound'; nodeId?: string; keyFingerprint?: string; keyId?: string; origin?: string; boundAt?: string; serverKeyFingerprints?: string[] } {
  const identity = loadNodeIdentity(0);
  if (!identity) return { state: 'none' };
  if (!identity.binding) return { state: 'unbound', keyFingerprint: keyFingerprint(identity.keyId), keyId: identity.keyId };
  return { state: 'bound', nodeId: identity.binding.nodeId, keyFingerprint: keyFingerprint(identity.keyId), keyId: identity.keyId,
    origin: identity.binding.origin, boundAt: identity.binding.boundAt, serverKeyFingerprints: identity.binding.serverKeys.map(key => keyFingerprint(key.keyId)) };
}

/** For tests. */
export function resetNodeEnrollmentState(): void {
  nextAttemptAt = 0; failures = 0; inFlight = false; lastLogged = ''; lastPinRefreshAt = 0;
}
