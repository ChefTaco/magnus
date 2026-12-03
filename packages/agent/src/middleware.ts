import type { Context, Next } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { NODE_MANAGER_SECRET as NODE_SECRET, NODE_MANAGER_SECRET_PREVIOUS as NODE_SECRET_PREVIOUS } from './env.js';
import { agentEnforcesNodeAuth, nodeAuthMode, nodeAuthNow, selfAudience } from './node-auth.js';
import { logger } from './utils/logger.js';
import { boundNodeIdentity } from './security/node-identity.js';
import { signedRequestAdmitted } from './security/request-floor.js';
import { NonceCache, nodeAudience, pathWithQueryOf, readNodeAuthHeaders, verifyNodeRequest } from './security/node-request-auth.js';

const serverNonces = new NonceCache();
const localDispatch = new WeakSet<Request>();
/**
 * Requests this middleware already let through. It is mounted for /api/v1/* and again on the
 * managed HTTP route, so it runs twice on that route: the second pass must not verify again,
 * because the nonce the first pass claimed would read as a replay (NODE_AUTH_REPLAY).
 */
const authenticated = new WeakSet<Request>();
let sharedSecretWarnedAt = 0;
const SELF_SIGNED_ROUTE = '/api/v1/health/check';

/**
 * Mark a request this process builds and hands to its own app (`app.request(request)`), such as the
 * in-process managed HTTP dispatch. Only an object created in this process can carry the mark, so a
 * request from the network never passes as local. Returns the request.
 */
export function markLocalDispatch(request: Request): Request {
  localDispatch.add(request);
  return request;
}

/** Largest request body the agent accepts (`MAGNUS_AGENT_BODY_LIMIT_BYTES`, default 16 MiB). */
export const DEFAULT_AGENT_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

export function agentBodyLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['MAGNUS_AGENT_BODY_LIMIT_BYTES']?.trim();
  if (!raw) return DEFAULT_AGENT_BODY_LIMIT_BYTES;
  const value = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= 1024 && value <= 256 * 1024 * 1024 ? value : DEFAULT_AGENT_BODY_LIMIT_BYTES;
}

/**
 * What requests that have not proved anything yet may make the agent hold. A request signed with
 * a pinned key id is buffered before its signature can be checked (the signature covers the body),
 * and key ids are public, so any peer can start such a request. The bytes of all of them together,
 * their number, and the number from one peer address are capped; a body that stops arriving is
 * dropped. A request over a cap is answered 429 before it is read.
 */
export const UNVERIFIED_BODY_LIMITS = { requests: 32, requestsPerPeer: 8, idleMs: 20_000 };
/** Bytes of unverified bodies held at once: four bodies of the largest accepted size. */
export const unverifiedBodyBudgetBytes = (env: NodeJS.ProcessEnv = process.env): number => 4 * agentBodyLimitBytes(env);
const unverified = { requests: 0, bytes: 0, peers: new Map<string, number>() };

/** For tests: what is held for unverified requests right now. */
export function unverifiedBodyUsage(): { requests: number; bytes: number } {
  return { requests: unverified.requests, bytes: unverified.bytes };
}

/** The address of the peer, or `unknown` for a request that did not come through the listener. */
export function peerAddress(c: Context): string {
  return (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? 'unknown';
}

type BodyOutcome = Uint8Array | 'TOO_LARGE' | 'BUSY' | 'STALLED';

/**
 * Read the request body once, stopping at the size limit, and cache it so handlers read the same
 * bytes (`c.req.json()` and friends use Hono's body cache). `TOO_LARGE` when the body is larger
 * than the limit: either the declared Content-Length or the bytes actually sent. With
 * `beforeVerification`, the body also counts against the caps above (`BUSY`, `STALLED`).
 */
async function boundedBody(c: Context, options: { beforeVerification?: boolean; limit?: number } = {}): Promise<BodyOutcome> {
  const limit = options.limit ?? agentBodyLimitBytes();
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return new Uint8Array();
  const cached = (c.req.bodyCache as unknown as { arrayBuffer?: Promise<ArrayBuffer> }).arrayBuffer;
  if (cached) return new Uint8Array(await cached);
  const discard = async (outcome: Exclude<BodyOutcome, Uint8Array>): Promise<Exclude<BodyOutcome, Uint8Array>> => {
    await c.req.raw.body?.cancel().catch(() => undefined);
    return outcome;
  };
  const declared = c.req.header('content-length');
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) return discard('TOO_LARGE');
  const counted = options.beforeVerification === true;
  const peer = counted ? peerAddress(c) : '';
  const budget = counted ? unverifiedBodyBudgetBytes() : Infinity;
  let reserved = 0;
  /** Reserve bytes of the shared budget; false when it is spent. */
  const reserve = (bytes: number): boolean => {
    if (!counted || bytes <= 0) return true;
    if (unverified.bytes + bytes > budget) return false;
    unverified.bytes += bytes;
    reserved += bytes;
    return true;
  };
  if (counted) {
    if (unverified.requests >= UNVERIFIED_BODY_LIMITS.requests || (unverified.peers.get(peer) ?? 0) >= UNVERIFIED_BODY_LIMITS.requestsPerPeer) return discard('BUSY');
    // A declared length is reserved whole, before a byte is read.
    if (!reserve(declared === undefined ? 0 : Number(declared))) return discard('BUSY');
    unverified.requests += 1;
    unverified.peers.set(peer, (unverified.peers.get(peer) ?? 0) + 1);
  }
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = c.req.raw.body?.getReader();
    if (reader) {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<'STALLED'>(resolve => { if (counted) timer = setTimeout(() => resolve('STALLED'), UNVERIFIED_BODY_LIMITS.idleMs); });
        const read = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
        if (read === 'STALLED') { await reader.cancel().catch(() => undefined); return 'STALLED'; }
        if (read.done) break;
        size += read.value.byteLength;
        if (size > limit) { await reader.cancel().catch(() => undefined); return 'TOO_LARGE'; }
        if (size > reserved && !reserve(size - reserved)) { await reader.cancel().catch(() => undefined); return 'BUSY'; }
        chunks.push(read.value);
      }
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    // Hono caches body promises here at runtime (its type says ArrayBuffer).
    (c.req.bodyCache as unknown as { arrayBuffer?: Promise<ArrayBuffer> }).arrayBuffer = Promise.resolve(body.buffer);
    return body;
  } finally {
    if (counted) {
      unverified.bytes -= reserved;
      unverified.requests -= 1;
      const remaining = (unverified.peers.get(peer) ?? 1) - 1;
      if (remaining > 0) unverified.peers.set(peer, remaining); else unverified.peers.delete(peer);
    }
  }
}

/** The refusal for a body that could not be taken. */
function bodyRefusal(c: Context, outcome: Exclude<BodyOutcome, Uint8Array>): Response {
  if (outcome === 'TOO_LARGE') return tooLarge(c);
  if (outcome === 'STALLED') return c.json({ success: false, error: { code: 'REQUEST_TIMEOUT', message: 'The request body stopped arriving before it could be verified' } }, 408);
  c.header('Retry-After', '1');
  return c.json({ success: false, error: { code: 'TOO_MANY_UNVERIFIED_REQUESTS', message: 'Too many requests are waiting to be verified; retry shortly' } }, 429);
}

function tooLarge(c: Context): Response {
  return c.json({ success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: `Request body exceeds ${agentBodyLimitBytes()} bytes` } }, 413);
}

function refused(c: Context, code: string, message: string): Response {
  return c.json({ success: false, error: { code, message } }, 401);
}

/** Constant-time string comparison to prevent timing attacks. */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Compare against self to avoid leaking length information via timing
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Auth middleware for control-api → node-manager calls (see docs/NODE_CREDENTIALS.md).
 *
 *   - A request this process dispatched to itself ({@link markLocalDispatch}) passes.
 *   - A request signed by a server key this agent pins is verified as such: made for this node (the
 *     audience), fresh, not replayed, and with the exact method, path, query and body. A signature
 *     that does not verify is refused even when a valid shared secret comes with it.
 *   - A request signed by this node's own key (the upgrade acceptance probe, run on this host) is
 *     accepted on the health check only.
 *   - Otherwise the shared secret (`x-node-token`) decides, unless NODE_AUTH_MODE=enforce is in
 *     effect: then a request without a valid signature is refused on every route.
 *
 * Accepts the active `NODE_MANAGER_SECRET` and, during a rotation, the bounded
 * `NODE_MANAGER_SECRET_PREVIOUS` grace credential so the control-api and agents
 * can be rolled in any order without a flag-day.
 */
export async function nodeAuthMiddleware(c: Context, next: Next): Promise<Response | void> {
  if (localDispatch.has(c.req.raw) || authenticated.has(c.req.raw)) { await next(); return; }
  const pass = async (): Promise<void> => { authenticated.add(c.req.raw); await next(); };
  const signature = readNodeAuthHeaders(name => c.req.header(name));
  if (signature === 'MALFORMED') return refused(c, 'NODE_SIGNATURE_INVALID', 'The server signature headers are malformed');
  if (signature) {
    const identity = boundNodeIdentity();
    if (identity && signature.keyId === identity.keyId) {
      // Signed by this node's own key: a process on this host that can read the key (the acceptance probe).
      if (c.req.method !== 'GET' || c.req.path !== SELF_SIGNED_ROUTE)
        return refused(c, 'NODE_SIGNATURE_INVALID', 'A request signed with the node key is accepted on the health check only');
      const verified = verifyNodeRequest({ headers: signature, publicKey: identity.publicKey, expectedNodeId: identity.binding.nodeId,
        audiences: [selfAudience(identity.binding.nodeId)], method: c.req.method, pathWithQuery: pathWithQueryOf(c.req.url), body: new Uint8Array() });
      if (!verified.ok) return refused(c, 'NODE_SIGNATURE_INVALID', 'The node signature does not verify');
      if (!serverNonces.claim(signature.keyId, signature.nonce)) return refused(c, 'NODE_AUTH_REPLAY', 'This signed request was already received');
      await pass();
      return;
    }
    const pinned = identity?.binding.serverKeys.find(key => key.keyId === signature.keyId);
    if (identity && pinned) {
      // The key IDs are public: bound what requests that are not verified yet can make the agent buffer.
      const body = await boundedBody(c, { beforeVerification: true });
      if (typeof body === 'string') return bodyRefusal(c, body);
      const verified = verifyNodeRequest({ headers: signature, publicKey: pinned.publicKey, expectedNodeId: identity.binding.nodeId,
        audiences: [nodeAudience(identity.binding.nodeId)], method: c.req.method, pathWithQuery: pathWithQueryOf(c.req.url),
        body, now: nodeAuthNow() });
      if (!verified.ok) return refused(c, verified.reason === 'SKEW' ? 'NODE_AUTH_SKEW' : 'NODE_SIGNATURE_INVALID',
        verified.reason === 'SKEW' ? 'The request timestamp is outside the accepted clock window' : 'The server signature does not verify for this node');
      // The replay cache does not survive a restart: what was signed before this agent last stopped is refused.
      if (!signedRequestAdmitted(Number(signature.timestamp), nodeAuthNow() - Date.now()))
        return refused(c, 'NODE_AUTH_REPLAY', 'This request was signed before this agent restarted; send it again');
      if (!serverNonces.claim(signature.keyId, signature.nonce)) return refused(c, 'NODE_AUTH_REPLAY', 'This signed request was already received');
      await pass();
      return;
    }
    // Signed by a key this agent has not pinned: judged by the shared secret, where that is still
    // accepted. Nothing a peer sends makes the agent replace its pinned keys; it reads them again
    // only from its own exchanges with the Control API (node-enrollment.ts).
  }
  // Enforce: the shared secret no longer opens this agent's API. This is what stops one node's
  // credentials from managing another node.
  if (agentEnforcesNodeAuth())
    return refused(c, 'NODE_SIGNATURE_REQUIRED', boundNodeIdentity()
      ? 'This agent accepts only requests signed by the Control API (NODE_AUTH_MODE=enforce)'
      : 'This agent was bound to a node key that it cannot use now; it accepts nothing until the identity is repaired or the node is enrolled again');
  const token = c.req.header('x-node-token');
  if (!token) {
    return c.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Missing x-node-token header' } }, 401);
  }

  // From 3.0.0 an agent may have no shared secret at all: nothing it could match is accepted.
  if (!NODE_SECRET) return refused(c, 'NODE_SIGNATURE_REQUIRED', 'This agent has no shared node secret; it accepts only requests signed by the Control API');

  // Evaluate both candidates unconditionally to avoid leaking which matched.
  const matchesActive = constantTimeEqual(token, NODE_SECRET);
  const matchesPrevious = NODE_SECRET_PREVIOUS.length > 0 && constantTimeEqual(token, NODE_SECRET_PREVIOUS);
  if (!matchesActive && !matchesPrevious) {
    return c.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid node token' } }, 401);
  }
  if (nodeAuthMode() === 'warn' && Date.now() - sharedSecretWarnedAt > 10 * 60_000) {
    sharedSecretWarnedAt = Date.now();
    logger.warn(`Shared node secret accepted on ${c.req.method} ${c.req.path}; set NODE_AUTH_MODE=enforce once this node has a key (docs/NODE_CREDENTIALS.md)`);
  }
  const body = await boundedBody(c);
  if (typeof body === 'string') return bodyRefusal(c, body);

  await pass();
}

/**
 * Whether the request proves itself the way a management request must: dispatched by this
 * process, signed by a pinned server key, or (where the shared secret is still accepted)
 * carrying it. A request without any credential is not judged at all. For routes that answer
 * everyone but say more to the Control API (`/api/v1/ping`).
 */
export async function nodeCredentialAccepted(c: Context): Promise<boolean> {
  if (localDispatch.has(c.req.raw) || authenticated.has(c.req.raw)) return true;
  if (!readNodeAuthHeaders(name => c.req.header(name)) && !c.req.header('x-node-token')) return false;
  let accepted = false;
  await nodeAuthMiddleware(c, async () => { accepted = true; });
  return accepted;
}
