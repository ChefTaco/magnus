/**
 * The control host as a managed node: only an administrator may reach into it.
 *
 * The host that runs this server is usually a node in its own inventory. Its agent runs as root
 * next to the server's secrets, so whoever may read files, run commands or change users, cron,
 * skills or services there holds the server itself. A caller that is not ADMIN (an OPERATOR, or a
 * service credential mapped to a lower role) is refused there.
 *
 * The rule is applied in the two places every such operation passes, keyed on the caller the
 * request runs for (services/caller-context.ts):
 *   - where a request to a node's agent is signed (services/node-agent-auth.ts), and
 *   - where a command is queued for a node (`assertNodeCommandReach`, called by every writer of a
 *     RemoteCommand row, and checked again for the recorded author when the worker dispatches it).
 * For a caller that is not ADMIN, everything is refused on the control host except a short list of
 * status reads and the Ardent bridge, which authorizes its own callers.
 */
import { isIP } from 'node:net';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { getDb } from '../db/index.js';
import { HttpError } from '../middleware/error-handler.js';
import type { UserRole } from '../types/index.js';
import { normalizeIpAddress } from '../utils/ip.js';
import { controlHostAgentTlsServername } from '../utils/local-tls.js';
import { currentCaller, type Caller } from './caller-context.js';

export const CONTROL_HOST_ADMIN_ONLY = 'CONTROL_HOST_ADMIN_ONLY';

export interface NodeRecord { id: string; name: string; hostname: string; ipAddress: string; metadata: string | null }
export interface LocalHostIdentity { addresses: ReadonlySet<string>; names: ReadonlySet<string>; nodeName: string; configured: ReadonlySet<string> }

function lower(value: string | undefined | null): string {
  return (value ?? '').trim().toLowerCase();
}

function bareAddress(value: string): string {
  const trimmed = normalizeIpAddress(value).toLowerCase();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

/** What this host is known as: its own addresses and names, and the nodes an operator listed. */
export function localHostIdentity(env: NodeJS.ProcessEnv = process.env): LocalHostIdentity {
  const addresses = new Set<string>(['127.0.0.1', '::1', '0.0.0.0', '::']);
  for (const list of Object.values(networkInterfaces())) for (const entry of list ?? []) addresses.add(bareAddress(entry.address.split('%')[0]!));
  const configuredIp = bareAddress(env['CONTROL_HOST_NODE_IP'] ?? '');
  if (configuredIp) addresses.add(configuredIp);
  const names = new Set<string>(['localhost']);
  for (const name of [osHostname(), env['CONTROL_HOST_NODE_HOSTNAME'], controlHostAgentTlsServername()]) if (lower(name)) names.add(lower(name));
  const nodeName = lower(env['CONTROL_HOST_NODE_NAME'] ?? env['CONTROL_NODE_SELF_NAME'] ?? osHostname());
  const configured = new Set((env['MAGNUS_CONTROL_HOST_NODES'] ?? '').split(',').map(lower).filter(Boolean));
  return { addresses, names, nodeName, configured };
}

/** Whether stored node metadata carries the marker the server sets on the record of its own host. */
export function isMarkedControlHost(metadata: string | null): boolean {
  if (!metadata) return false;
  try { return (JSON.parse(metadata) as { managedControlHost?: unknown } | null)?.managedControlHost === true; } catch { return false; }
}

/** Client-supplied node metadata without the keys only the server sets. */
export function withoutServerOwnedMetadata<T extends Record<string, unknown> | undefined>(metadata: T): T {
  if (!metadata || !('managedControlHost' in metadata)) return metadata;
  const { managedControlHost: _dropped, ...rest } = metadata;
  return rest as T;
}

/** Whether an address or name a node would be dialed at is this host itself. */
export function isLocalNodeAddress(value: string, local: LocalHostIdentity = localHostIdentity()): boolean {
  const address = bareAddress(value);
  if (!address) return false;
  if (isIP(address) !== 0) return local.addresses.has(address) || address.startsWith('127.');
  return local.names.has(address);
}

/**
 * Whether an inventory record is the control host: the record the server keeps for its own host
 * (`managedControlHost` in its metadata, see services/control-host-node.ts), a record whose address
 * or host name is this host's own, or one the operator listed in MAGNUS_CONTROL_HOST_NODES (for a
 * server in a container, which cannot see the host it runs on).
 */
export function isControlHostRecord(node: NodeRecord, local: LocalHostIdentity = localHostIdentity()): boolean {
  if (isMarkedControlHost(node.metadata)) return true;
  if ([node.id, node.name, node.hostname].some((value) => local.configured.has(lower(value)))) return true;
  if (isLocalNodeAddress(node.ipAddress, local) || local.names.has(lower(node.hostname))) return true;
  return process.env['CONTROL_HOST_NODE_ENABLED'] !== 'false' && local.nodeName !== '' && lower(node.name) === local.nodeName;
}

const FRESH_MS = 30_000;
const RETRY_MS = 5_000;
let known: { ids: ReadonlySet<string>; at: number; loaded: boolean } = { ids: new Set(), at: 0, loaded: false };
let loading: Promise<void> | null = null;

/** Read which inventory records are the control host. Kept for 30 seconds; a failed read keeps the last answer. */
export async function ensureControlHostNodes(now = Date.now()): Promise<void> {
  if (now - known.at < (known.loaded ? FRESH_MS : RETRY_MS)) return;
  loading ??= (async () => {
    try {
      const nodes = await getDb().node.findMany({ select: { id: true, name: true, hostname: true, ipAddress: true, metadata: true } });
      const local = localHostIdentity();
      known = { ids: new Set(nodes.filter((node) => isControlHostRecord(node, local)).map((node) => node.id)), at: Date.now(), loaded: true };
    } catch (error) {
      // The inventory could not be read: the request that needs it fails on its own queries too.
      known = { ...known, at: Date.now() };
      console.warn(`[control-host] could not read the node inventory: ${error instanceof Error ? error.message : String(error)}`);
    } finally { loading = null; }
  })();
  await loading;
}

/** Forget the cached answer, after a node record changed. */
export function invalidateControlHostNodes(): void {
  known = { ...known, at: 0 };
}

/** For tests: set or clear what is known without a database. */
export function setControlHostNodesForTest(ids: Iterable<string> | null): void {
  known = ids === null ? { ids: new Set(), at: 0, loaded: false } : { ids: new Set(ids), at: Date.now(), loaded: true };
}

/** Whether `nodeId` is the control host, by the last inventory read. */
export function isControlHostNode(nodeId: string): boolean {
  return known.ids.has(nodeId);
}

/** Agent routes that only report status. A caller of any role may read them on the control host. */
const STATUS_READS = [
  /^\/ping$/, /^\/health\/(?:collect|software)$/, /^\/(?:hermes|codex|ardent)\/state$/, /^\/storage-evidence$/, /^\/network-info$/,
  /^\/commands\/receipts\/[^/]+(?:\/trace)?$/, /^\/agent-upgrade\/preflight$/,
  // Authenticated and then answered 404 by every agent: runs nothing.
  /^\/commands\/managed-http$/,
];
/** The Ardent bridge: profile reads, and the one managed action route. routes/ardent.ts authorizes its callers. */
const ARDENT_READ = /^\/ardent\/profiles\/[A-Za-z0-9_-]{1,64}\//;
const ARDENT_ACTION = '/ardent/action';
const MANAGED_HTTP = '/commands/managed-http';

/** The agent route of a request URL path: what follows `/api/v1`, without the query. */
function agentRoute(pathWithQuery: string): string {
  const path = pathWithQuery.split('?')[0] ?? '';
  const at = path.indexOf('/api/v1/');
  return at === -1 ? path : path.slice(at + '/api/v1'.length);
}

export interface AgentRequestShape { method: string; pathWithQuery: string; body?: string | Uint8Array | undefined }

/** Whether a request to the control host's agent is one a caller who is not ADMIN may make. */
export function isOpenControlHostRequest(request: AgentRequestShape): boolean {
  const method = request.method.toUpperCase();
  const route = agentRoute(request.pathWithQuery);
  if (method === 'GET' || method === 'HEAD') return STATUS_READS.some((pattern) => pattern.test(route)) || ARDENT_READ.test(route);
  if (method === 'POST' && route === MANAGED_HTTP) {
    // A managed mutation names the route it runs in its body; only the Ardent action route is open.
    try {
      const text = typeof request.body === 'string' ? request.body : Buffer.from(request.body ?? new Uint8Array()).toString('utf8');
      const inner = JSON.parse(text) as { method?: unknown; path?: unknown };
      return inner.method === 'POST' && inner.path === ARDENT_ACTION;
    } catch { return false; }
  }
  return false;
}

function refuse(what: string): never {
  throw new HttpError(403, CONTROL_HOST_ADMIN_ONLY,
    `This node is the Magnus control host. Only an administrator may ${what} there.`);
}

function restricted(caller: Caller | undefined, nodeId: string | undefined): caller is Caller {
  return caller !== undefined && caller.role !== 'ADMIN' && nodeId !== undefined && isControlHostNode(nodeId);
}

/**
 * Make sure the inventory was read lately before a caller below ADMIN reaches a node. Awaited at
 * every asynchronous step that leads to a node; an administrator and the server's own work skip it.
 */
export async function prepareNodeReach(caller = currentCaller()): Promise<void> {
  if (caller !== undefined && caller.role !== 'ADMIN') await ensureControlHostNodes();
}

/**
 * Called where a request to an agent is signed, which is synchronous: it decides on the last
 * inventory read (`prepareNodeReach` runs first on every path, and the server refreshes it on a
 * timer). Throws for a caller who is not ADMIN reaching into the control host.
 */
export function assertAgentRequestReach(nodeId: string | undefined, request: AgentRequestShape, caller = currentCaller()): void {
  if (restricted(caller, nodeId) && !isOpenControlHostRequest(request)) refuse('read or change files, run commands, or manage users, cron, skills and services');
}

/** Called before a managed mutation is admitted, so a refused one leaves no command record. The signing point repeats the rule. */
export async function assertManagedMutationReach(nodeId: string | undefined, method: string, route: string, caller = currentCaller()): Promise<void> {
  await prepareNodeReach(caller);
  if (restricted(caller, nodeId) && !(method.toUpperCase() === 'POST' && route === ARDENT_ACTION))
    refuse('read or change files, run commands, or manage users, cron, skills and services');
}

/** Called where a command is queued for a node. */
export async function assertNodeCommandReach(nodeId: string, caller = currentCaller()): Promise<void> {
  await prepareNodeReach(caller);
  if (restricted(caller, nodeId)) refuse('run commands');
}

/**
 * Called by routes that store work for a node before (or without) calling its agent in the same
 * request: a schedule, a role, a rollout. The stored work would otherwise reach the node later.
 */
export async function assertNodeOperationReach(nodeId: string, what: string, caller = currentCaller()): Promise<void> {
  await prepareNodeReach(caller);
  if (restricted(caller, nodeId)) refuse(what);
}

/** Called by routes that change the control host's own inventory record or address. */
export async function assertNodeRecordReach(nodeId: string, caller = currentCaller()): Promise<void> {
  await prepareNodeReach(caller);
  if (restricted(caller, nodeId)) refuse('change its record');
}

/** A caller who is not ADMIN may not point a node record at this host: that record would be the control host. */
export function assertNodeAddressReach(address: string, caller = currentCaller()): void {
  if (caller !== undefined && caller.role !== 'ADMIN' && isLocalNodeAddress(address)) refuse('register or re-address a node at its address');
}

/** Refresh the inventory read on a timer, so the signing point never decides on an old answer. */
export function startControlHostRefresh(intervalMs = FRESH_MS): () => void {
  const timer = setInterval(() => { void ensureControlHostNodes(); }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Service credentials that the authentication middleware maps to a role below ADMIN. */
const NON_ADMIN_SERVICE = /^service:(?:magnus-plugin-operator|magnus-plugin-read:|shared-resource|magnus-fleet-check|observability-collector)/;

async function roleOfActor(actorId: string | null | undefined): Promise<UserRole | 'unknown'> {
  if (!actorId) return 'unknown';
  if (NON_ADMIN_SERVICE.test(actorId)) return 'OPERATOR';
  const user = await getDb().user.findFirst({ where: { OR: [{ id: actorId }, { email: actorId }] }, select: { role: true } });
  return user ? user.role as UserRole : 'unknown';
}

/**
 * Checked by the command worker before it dispatches a queued command: a command whose recorded
 * author is a person or credential below ADMIN does not run on the control host unless an
 * administrator approved it. The server's own work and other services' grants have no such author.
 */
export async function assertQueuedCommandReach(command: { nodeId: string; createdBy: string; approvedBy?: string | null }): Promise<void> {
  await ensureControlHostNodes();
  if (!isControlHostNode(command.nodeId)) return;
  const author = await roleOfActor(command.createdBy);
  if (author === 'unknown' || author === 'ADMIN') return;
  if (await roleOfActor(command.approvedBy) === 'ADMIN') return;
  throw new Error('This node is the Magnus control host. Only an administrator may run commands there; the command was not sent.');
}
