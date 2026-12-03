/**
 * auth.ts — Control API authentication middleware.
 *
 * Local Magnus HS256 user tokens and purpose-specific API and service
 * credentials. When OATHWEAVE_ISSUER is configured, RS256 bearer tokens are
 * Oathweave resource tokens (see oathweave.ts). The external IAM mode
 * (IAM_CORE_URL) was removed in 4.0.0.
 */

import type { Context, Next } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createHash } from 'node:crypto';
import * as jose from 'jose';
import type { AppVariables, AuthTokenPayload, SecurityPermission, UserRole } from '../types/index.js';
import { HttpError } from './error-handler.js';
import {
  JWT_SECRET as jwtSecretRaw,
  API_SECRET as configuredApiSecret,
  MAGNUS_COLLECTOR_TOKEN_SHA256,
  MAGNUS_PLUGIN_API_ENABLED,
  MAGNUS_PLUGIN_READ_TOKEN_DIGESTS_JSON,
  MAGNUS_PLUGIN_OPERATOR_TOKEN_SHA256,
  MAGNUS_APPROVAL_BRIDGE_CONSUMER,
  MAGNUS_SHARED_RESOURCE_TOKEN_SHA256,
  MAGNUS_SHARED_RESOURCE_TOKEN_DIGESTS_JSON,
  MAGNUS_FLEET_CHECK_TOKEN_SHA256,
} from '../utils/env.js';
import { verifyWithRotation } from '../services/credential-rotation-service.js';
import { getCurrentUserStatus } from './user-status.js';
import { matchesSha256Digest, timingSafeEqualString as safeEqual } from '@hivemagnus/hive-common/secrets';
import { OathweaveAccessDenied, oathweaveAuthentication } from './oathweave.js';
import { normalizeIpAddress } from '../utils/ip.js';
import { runWithCaller } from '../services/caller-context.js';

// ──────────────────────────────────────────────────────────
// HS256 key for locally issued user tokens
// ──────────────────────────────────────────────────────────

/** What a locally issued user token is signed with and for. Verification accepts nothing else. */
const USER_TOKEN_ALGORITHM = 'HS256';
export const USER_TOKEN_ISSUER = 'magnus-server';
export const USER_TOKEN_AUDIENCE = 'magnus-api';

const JWT_SECRET_KEY = jwtSecretRaw
  ? new TextEncoder().encode(jwtSecretRaw)
  : null;

/** The actor of the Hermes plugin operator credential (`MAGNUS_PLUGIN_OPERATOR_TOKEN_SHA256`). */
export const PLUGIN_OPERATOR_ACTOR_ID = 'service:magnus-plugin-operator';

function matchesBearerDigest(token: string, expectedDigest: string): boolean {
  return matchesSha256Digest(token, expectedDigest);
}

const ARDENT_PROFILE = String.raw`^/api/v1/ardent/installations/[A-Za-z0-9._-]{1,128}/profiles/[A-Za-z0-9._-]{1,128}`;
const ARDENT_UUID = '[0-9a-f-]{36}';
/** The Ardent bridge a linked service identity may use. Everything else answers 403. */
const ARDENT_SERVICE_READS = [
  /^\/api\/v1\/ardent\/(?:profiles|installations)$/,
  /^\/api\/v1\/ardent\/installations\/[A-Za-z0-9._-]{1,128}$/,
  new RegExp(`${ARDENT_PROFILE}/(?:status|profile|config|skills|memory/status|sessions|sessions/${ARDENT_UUID}/messages|tasks|tasks/${ARDENT_UUID}(?:/events|/stream|/artifacts|/recovery|/lineage)?|identity/(?:soul|identity)|artifacts/[a-f0-9]{64}(?:/manifest|/manifest/v2|/content|/renditions)?|artifacts/imports(?:/[a-f0-9]{32})?|development)$`),
  // The Lucent operator reads (node agent studio 7); nothing else under plugins/.
  new RegExp(`${ARDENT_PROFILE}/plugins/lucent/(?:status|runs/${ARDENT_UUID}|beliefs(?:/${ARDENT_UUID})?|strategies|reviews|projections/${ARDENT_UUID}|discrepancies|fidelity|study-requests)$`),
  new RegExp(`^/api/v1/ardent/agents/operations/${ARDENT_UUID}(?:/stream)?$`),
  /^\/api\/v1\/ardent\/dependencies$/,
  new RegExp(`${ARDENT_PROFILE}/definition$`),
];
const ARDENT_SERVICE_WRITES = [
  new RegExp(`${ARDENT_PROFILE}/(?:action|hivemem|model-credential)$`),
  /^\/api\/v1\/ardent\/agents$/,
  new RegExp(`^/api/v1/ardent/agents/operations/${ARDENT_UUID}/resume$`),
  /^\/api\/v1\/ardent\/agent-definitions\/(?:validate|install)$/,
];

export function isScopedServiceRequestAllowed(
  service: 'plugin-read' | 'plugin-operator' | 'fleet' | 'shared-resource' | 'ardent-service',
  method: string,
  path: string,
): boolean {
  if (service === 'ardent-service') {
    return (method === 'GET' && ARDENT_SERVICE_READS.some((pattern) => pattern.test(path)))
      || (method === 'POST' && ARDENT_SERVICE_WRITES.some((pattern) => pattern.test(path)));
  }
  const pluginExactReads = new Set([
    '/api/v1/stats/overview', '/api/v1/fleet-checks/latest', '/api/v1/fleet-checks/runs',
    '/api/v1/nodes', '/api/v1/nodes/wazuh/summary', '/api/v1/nodes/system-updates/summary',
    '/api/v1/nodes/tailscale/summary',
    '/api/v1/hermes/installations', '/api/v1/anomalies/summary', '/api/v1/anomalies',
    '/api/v1/anomalies/correlations', '/api/v1/anomalies/timeline', '/api/v1/commands',
    '/api/v1/cron', '/api/v1/dependencies', '/api/v1/ops/readiness', '/api/v1/ops/dependency-health',
    '/api/v1/ops/timeline', '/api/v1/ops/incident-summary', '/api/v1/ops/hermes-effective-state',
    '/api/v1/ops/package-security-posture', '/api/v1/alerts/violations', '/api/v1/audit',
    '/api/v1/ops/codex-fleet-status',
    '/api/v1/predictions', '/api/v1/skills', '/api/v1/security-fusion/overview',
    '/api/v1/security-fusion/cases', '/api/v1/security-fusion/events',
    '/api/v1/security-fusion/evidence',
  ]);
  const pluginDynamicRead = [
    /^\/api\/v1\/hermes\/installations\/[^/]+$/,
    /^\/api\/v1\/commands\/[^/]+(?:\/result)?$/,
    /^\/api\/v1\/predictions\/[^/]+$/,
    /^\/api\/v1\/security-fusion\/cases\/[^/]+$/,
    /^\/api\/v1\/security-fusion\/entities\/[^/]+$/,
    /^\/api\/v1\/nodes\/(?!tags$|compare$|scan-users$|register$|wazuh$|system-updates$)[^/]+(?:\/health(?:\/history)?)?$/,
  ].some((pattern) => pattern.test(path));
  const pluginWrites = new Set([
    '/api/v1/commands', '/api/v1/logs/query', '/api/v1/ops/remediation-plan/classify',
    '/api/v1/ops/engineering/dependency-impact', '/api/v1/ops/engineering/runbook-assessment',
    '/api/v1/ops/engineering/delivery-assessment', '/api/v1/ops/engineering/forecast-assessment',
    '/api/v1/ops/engineering/restore-assessment',
  ]);
  const pluginDynamicWrite = /^\/api\/v1\/security-fusion\/cases\/[^/]+\/investigations$/.test(path);
  if (service === 'plugin-read') return method === 'GET' && (pluginExactReads.has(path) || pluginDynamicRead);
  if (service === 'plugin-operator') {
    return (method === 'POST' && (pluginWrites.has(path) || pluginDynamicWrite))
      || (method === 'GET' && path === '/api/v1/ops/engineering/catalog');
  }
  if (service === 'shared-resource') {
    return (method === 'GET' && (/^\/api\/v1\/shared-resource-leases\/[A-Za-z0-9_-]{16,64}$/.test(path)
        || /^\/api\/v1\/shared-resource-leases\/operation\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(path)))
      || (method === 'POST' && (path === '/api/v1/shared-resource-leases/reserve'
        || /^\/api\/v1\/shared-resource-leases\/[A-Za-z0-9_-]{16,64}\/(?:start|unknown|settle)$/.test(path)));
  }
  return method === 'GET' && new Set([
    '/api/v1/stats/overview', '/api/v1/nodes', '/api/v1/anomalies', '/api/v1/anomalies/summary',
  ]).has(path);
}

function assertScopedServiceRequest(
  c: Context<AppVariables>,
  service: 'plugin-read' | 'plugin-operator' | 'fleet' | 'shared-resource' | 'ardent-service',
): void {
  const allowed = isScopedServiceRequestAllowed(service, c.req.method, c.req.path);
  if (!allowed) {
    throw new HttpError(403, 'FORBIDDEN', `${service} credential is endpoint-scoped`);
  }
}

function matchingPluginReadConsumer(token: string): string | null {
  let registry: Record<string, unknown>;
  try {
    registry = JSON.parse(MAGNUS_PLUGIN_READ_TOKEN_DIGESTS_JSON) as Record<string, unknown>;
  } catch {
    return null;
  }
  const digest = createHash('sha256').update(token).digest('hex');
  for (const [consumer, expected] of Object.entries(registry)) {
    if (typeof expected === 'string' && matchesBearerDigest(token, expected) && safeEqual(digest, expected)) {
      return consumer;
    }
  }
  return null;
}

function matchingSharedResourceConsumer(token: string): string | null {
  let registry: Record<string, unknown>;
  try { registry = JSON.parse(MAGNUS_SHARED_RESOURCE_TOKEN_DIGESTS_JSON) as Record<string, unknown>; }
  catch { return null; }
  const digest = createHash('sha256').update(token).digest('hex');
  for (const [consumer, expected] of Object.entries(registry)) {
    if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(consumer) && typeof expected === 'string'
      && matchesBearerDigest(token, expected) && safeEqual(digest, expected)) return consumer;
  }
  return null;
}

// ──────────────────────────────────────────────────────────
// Core auth middleware
// ──────────────────────────────────────────────────────────

export type ApiSecretBypass = 'off' | 'loopback' | 'on';

/** MAGNUS_API_SECRET_BYPASS: where the `x-api-secret` ADMIN bypass is honoured. Default `on`. */
export function apiSecretBypassMode(): ApiSecretBypass {
  const value = (process.env['MAGNUS_API_SECRET_BYPASS'] ?? '').trim().toLowerCase();
  return value === 'off' || value === 'loopback' ? value : 'on';
}

/** True only for a loopback socket peer. Forwarding headers are never consulted. */
function socketPeerIsLoopback(c: Context): boolean {
  let address = '';
  try { address = normalizeIpAddress(getConnInfo(c).remote.address ?? ''); } catch { return false; }
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
}

function apiSecretBypassAllowed(c: Context): boolean {
  const mode = apiSecretBypassMode();
  return mode === 'on' || (mode === 'loopback' && socketPeerIsLoopback(c));
}

/**
 * Verify the credential, attach AuthTokenPayload to the context, and run the rest of the request
 * for that caller (services/caller-context.ts), so rules that depend on the caller's role hold
 * wherever the request ends up, such as where a request to a node's agent is signed.
 */
export async function authMiddleware(c: Context<AppVariables>, next: Next): Promise<void> {
  await authenticate(c, async () => {
    const user = c.var.user;
    if (!user) { await next(); return; }
    await runWithCaller({ userId: user.userId, role: user.role }, next);
  });
}

async function authenticate(c: Context<AppVariables>, next: Next): Promise<void> {
  // API-secret bypass (system calls from the dashboard, etc.)
  // MAGNUS_API_SECRET_BYPASS=off
  // ignores the header everywhere, and `loopback` honours it only from a loopback socket peer;
  // an ignored header falls through to bearer authentication.
  const apiSecret = c.req.header('x-api-secret');
  if (apiSecret && configuredApiSecret && apiSecretBypassAllowed(c)
    && verifyWithRotation('API_SECRET', configuredApiSecret, apiSecret)) {
    c.set('user', {
      userId: 'system',
      email: 'system@magnus.local',
      role: 'ADMIN' as UserRole,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    } satisfies AuthTokenPayload);
    await next();
    return;
  }

  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed Authorization header');
  }

  const token = header.slice(7);

  // Hermes plugin credentials are honoured only when the plugin API is enabled.
  const pluginReadConsumer = MAGNUS_PLUGIN_API_ENABLED ? matchingPluginReadConsumer(token) : null;
  if (pluginReadConsumer) {
    const approvalBridge = Boolean(MAGNUS_APPROVAL_BRIDGE_CONSUMER) && pluginReadConsumer === MAGNUS_APPROVAL_BRIDGE_CONSUMER && (
      (c.req.method === 'GET' && /^\/api\/v1\/team-approvals\/plans(?:\/[^/]+)?$/.test(c.req.path))
      || (c.req.method === 'POST' && c.req.path === '/api/v1/team-approvals/decisions')
    );
    // Decision POST additionally requires a signed approval assertion; this
    // never grants general operator writes to a read-only plugin credential.
    if (!approvalBridge) assertScopedServiceRequest(c, 'plugin-read');
    c.set('user', {
      userId: `service:magnus-plugin-read:${pluginReadConsumer}`, email: '', role: 'VIEWER',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    } satisfies AuthTokenPayload);
    await next();
    return;
  }

  if (MAGNUS_PLUGIN_API_ENABLED && matchesBearerDigest(token, MAGNUS_PLUGIN_OPERATOR_TOKEN_SHA256)) {
    assertScopedServiceRequest(c, 'plugin-operator');
    c.set('user', {
      userId: PLUGIN_OPERATOR_ACTOR_ID, email: '', role: 'OPERATOR',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    } satisfies AuthTokenPayload);
    await next();
    return;
  }

  const sharedResourceConsumer = matchingSharedResourceConsumer(token);
  if (sharedResourceConsumer || matchesBearerDigest(token, MAGNUS_SHARED_RESOURCE_TOKEN_SHA256)) {
    assertScopedServiceRequest(c, 'shared-resource');
    c.set('user', {
      userId: sharedResourceConsumer ? `service:shared-resource:${sharedResourceConsumer}` : 'service:shared-resource-client',
      email: '', role: 'OPERATOR',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    } satisfies AuthTokenPayload);
    await next();
    return;
  }

  if (matchesBearerDigest(token, MAGNUS_FLEET_CHECK_TOKEN_SHA256)) {
    assertScopedServiceRequest(c, 'fleet');
    c.set('user', {
      userId: 'service:magnus-fleet-check', email: '', role: 'VIEWER',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    } satisfies AuthTokenPayload);
    await next();
    return;
  }

  // An optional external observability collector has a dedicated read-only
  // credential. Store only its digest and confine it to the collector endpoints.
  if (MAGNUS_COLLECTOR_TOKEN_SHA256) {
    const tokenDigest = createHash('sha256').update(token).digest('hex');
    if (safeEqual(tokenDigest, MAGNUS_COLLECTOR_TOKEN_SHA256)) {
      const allowed = c.req.method === 'GET' && new Set([
        '/api/v1/nodes',
        '/api/v1/hermes/installations',
        '/api/v1/ops/observations',
        '/api/v1/ops/capacity-advice',
      ]).has(c.req.path);
      if (!allowed) {
        throw new HttpError(403, 'FORBIDDEN', 'Collector credential is read-only and endpoint-scoped');
      }
      c.set('user', {
        userId: 'service:observability-collector',
        email: '',
        role: 'VIEWER' as UserRole,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      } satisfies AuthTokenPayload);
      await next();
      return;
    }
  }

  // ── Oathweave resource tokens: RS256 ──────────────────
  // A token this verifier claims is decided here. Failure never falls through.
  let oathweaveUser: AuthTokenPayload | undefined;
  try {
    oathweaveUser = await oathweaveAuthentication(token);
  } catch (error) {
    if (error instanceof OathweaveAccessDenied) {
      throw new HttpError(403, 'FORBIDDEN', 'This identity has no linked Magnus account or permission');
    }
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or inactive identity session');
  }
  if (oathweaveUser) {
    // A linked service identity reaches only the Ardent bridge.
    if (oathweaveUser.service) assertScopedServiceRequest(c, 'ardent-service');
    c.set('user', oathweaveUser);
    await next();
    return;
  }

  // ── Local HS256 user tokens ───────────────────────────
  if (!JWT_SECRET_KEY) {
    throw new HttpError(500, 'CONFIGURATION_ERROR', 'No JWT_SECRET configured');
  }

  let claims: AuthTokenPayload;
  try {
    // Only this server's own user tokens: HS256, its issuer and its audience. A token signed with
    // the same key for another purpose, or with another algorithm in its header, is refused.
    const { payload } = await jose.jwtVerify(token, JWT_SECRET_KEY, {
      algorithms: [USER_TOKEN_ALGORITHM], issuer: USER_TOKEN_ISSUER, audience: USER_TOKEN_AUDIENCE,
    });
    claims = payload as unknown as AuthTokenPayload;
  } catch {
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }

  // The signed role is only a snapshot: deactivated, deleted, or demoted users
  // must not keep access until the token expires. The database role wins.
  const current = typeof claims.userId === 'string' && claims.userId
    ? await getCurrentUserStatus(claims.userId)
    : null;
  if (!current?.active) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
  // A password change ends the sessions issued for the old password. Every token this server
  // issues carries the stamp (since 3.4.0); one without it is refused.
  if (typeof claims.sessionStamp !== 'string' || !current.sessionStamp || !safeEqual(claims.sessionStamp, current.sessionStamp)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
  c.set('user', { ...claims, role: current.role });

  await next();
}

/** Create a signed HS256 JWT for a local user. */
export async function signUserToken(payload: Omit<AuthTokenPayload, 'iat' | 'exp'>): Promise<string> {
  if (!JWT_SECRET_KEY) {
    throw new Error('signUserToken needs JWT_SECRET');
  }
  const expiry = process.env['JWT_EXPIRY'] ?? '24h';
  return new jose.SignJWT(payload as unknown as jose.JWTPayload)
    .setProtectedHeader({ alg: USER_TOKEN_ALGORITHM })
    .setIssuer(USER_TOKEN_ISSUER)
    .setAudience(USER_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(JWT_SECRET_KEY);
}

/** Extract user from context (set by authMiddleware). */
export function getUser(c: Context<AppVariables>): AuthTokenPayload {
  const user = c.var.user;
  // Runtime guard — user is always set by authMiddleware before this is called
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', 'Not authenticated');
  return user;
}

/** Check that the authenticated user has one of the required roles. */
export function requireRole(...roles: UserRole[]) {
  return async (c: Context<AppVariables>, next: Next): Promise<void> => {
    const user = getUser(c);
    if (!roles.includes(user.role)) {
      throw new HttpError(403, 'FORBIDDEN', `Requires one of: ${roles.join(', ')}`);
    }
    await next();
  };
}

const ROLE_PERMISSIONS: Readonly<Record<UserRole, ReadonlySet<SecurityPermission>>> = {
  ADMIN: new Set(['security-fusion:read', 'security-fusion:evidence:read']),
  OPERATOR: new Set(['security-fusion:read']),
  VIEWER: new Set(['security-fusion:read']),
};

export function hasPermission(user: AuthTokenPayload, permission: SecurityPermission): boolean {
  return ROLE_PERMISSIONS[user.role]?.has(permission) ?? false;
}

/** Require an explicit permission rather than treating any dashboard session as access. */
export function requirePermission(permission: SecurityPermission) {
  return async (c: Context<AppVariables>, next: Next): Promise<void> => {
    if (!hasPermission(getUser(c), permission)) {
      throw new HttpError(403, 'FORBIDDEN', `Requires permission: ${permission}`);
    }
    await next();
  };
}
