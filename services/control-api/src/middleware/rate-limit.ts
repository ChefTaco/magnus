import type { Context, MiddlewareHandler } from 'hono';
import { Redis } from 'ioredis';
import { HiveError } from '@hivemagnus/hive-common/errors';
import {
  addressKey, createRateLimiter, createRedisSlidingWindowStore, enforceRateLimit, resolveClientAddress,
  trustedProxies, type RateLimiter, type RateLimitStore, type TrustedProxies,
} from '@hivemagnus/hive-common/rate-limit';
import { incMetric } from '../routes/metrics.js';
import { heartbeatPeerAddress } from '../utils/heartbeat-peer.js';
import { oathweaveRateLimitSubject } from './oathweave.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const REDIS_PREFIX = process.env['REDIS_PREFIX'] ?? 'magnus-';

let _redis: Redis | null = null;
let lastRateLimitError: string | null = null;
let lastRateLimitErrorAt: string | null = null;

function getRedis(): Redis {
  if (!_redis) {
    _redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: true });
    _redis.connect().catch(() => {
      // Reported through getRateLimitHealth() when a request finds Redis unavailable.
    });
  }
  return _redis;
}

/**
 * A HiveCommon sliding-window store on a Redis sorted set: `max` requests per `windowMs`, shared by
 * every server process and kept across restarts. Refused requests count too, so a client that keeps
 * retrying stays refused, and `Retry-After` names when a slot frees (`retryAfter: 'oldest'`). The
 * key passed in is the Redis key. Throws when Redis is unavailable or answers with an error.
 */
function redisWindowStore(max: number, windowMs: number): RateLimitStore {
  return createRedisSlidingWindowStore({ redis: getRedis, windowMs, max, retryAfter: 'oldest' });
}

let proxies: { raw: string; trusted: TrustedProxies } | undefined;

/**
 * Proxies whose `X-Forwarded-For` the rate limiter believes (`MAGNUS_TRUSTED_PROXIES`: addresses,
 * CIDR ranges and the presets `loopback`, `private`, `linklocal`). Unset trusts none, so the socket
 * peer is the client, as before: port 4000 is directly reachable by fleet peers, and a
 * caller-controlled forwarding header must never rotate a rate-limit identity. The env schema
 * refuses an invalid list at startup.
 */
export function rateLimitTrustedProxies(): TrustedProxies {
  const raw = process.env['MAGNUS_TRUSTED_PROXIES'] ?? '';
  if (proxies?.raw !== raw) proxies = { raw, trusted: trustedProxies(raw) };
  return proxies.trusted;
}

/**
 * The client address of a request as the rate limiter sees it: the socket peer, or the address a
 * trusted proxy forwarded. Empty when there is no usable peer.
 */
export function rateLimitClientAddress(c: Context): string {
  const client = resolveClientAddress({ peer: heartbeatPeerAddress(c) || undefined, forwardedFor: c.req.header('x-forwarded-for'),
    trusted: rateLimitTrustedProxies() });
  return client.decision === 'unknown_peer' ? '' : client.address;
}

/** The client a request is charged to when it carries no verified subject. */
function clientKey(c: Context): string {
  const client = resolveClientAddress({
    // The Node socket peer; adapter-free requests (tests) fall back as heartbeatPeerAddress() does.
    peer: heartbeatPeerAddress(c) || undefined,
    forwardedFor: c.req.header('x-forwarded-for'),
    trusted: rateLimitTrustedProxies(),
  });
  // Every IPv6 address keeps its own bucket: agents on one LAN /64, or on a mesh VPN whose nodes
  // all share a prefix, would otherwise share one budget on the fail-closed agent routes.
  return client.decision === 'unknown_peer' ? 'unknown-peer' : addressKey(client.address, { ipv6PrefixLength: 128 });
}

function tooManyRequests(c: Context, error: HiveError): Response {
  c.header('Retry-After', error.headers?.['retry-after'] ?? '60');
  return c.json({ error: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' }, 429);
}

/**
 * Rate limiter on HiveCommon `/rate-limit`, backed by its Redis sliding window (see `redisWindowStore()`).
 * Keyed by the verified subject of an Oathweave token, otherwise by the client address.
 * When Redis is unavailable or a command fails, a `failClosed` route answers 503; any other route falls back to an
 * in-process HiveCommon token bucket with the same budget.
 *
 * @param opts.windowMs  Time window in milliseconds (default: 60_000 = 1 minute)
 * @param opts.max       Maximum requests per window (default: 100)
 * @param opts.serviceMax Maximum for a linked Oathweave service identity (default: max)
 * @param opts.keyPrefix Redis key prefix segment (default: 'rl')
 */
export function rateLimitMiddleware(
  opts: { windowMs?: number; max?: number; serviceMax?: number; keyPrefix?: string; failClosed?: boolean } = {},
): MiddlewareHandler {
  const windowMs = opts.windowMs ?? 60_000;
  const personMax = opts.max ?? 100;
  const serviceMax = opts.serviceMax ?? personMax;
  const prefix = opts.keyPrefix ?? 'rl';
  const stores = { person: redisWindowStore(personMax, windowMs), service: redisWindowStore(serviceMax, windowMs) };
  const fallbacks: Record<'person' | 'service', RateLimiter> = {
    person: createRateLimiter({ limit: personMax, windowMs }),
    service: createRateLimiter({ limit: serviceMax, windowMs }),
  };

  return async (c, next) => {
    const authorization = c.req.header('Authorization');
    const subject = authorization?.startsWith('Bearer ')
      ? await oathweaveRateLimitSubject(authorization.slice(7))
      : undefined;
    // Behind a same-origin ingress every browser shares one peer address, so a
    // verified subject gets its own bucket. Anything else, including a token
    // that failed verification, stays on the client-address bucket.
    const identity = subject ? `subject:${subject}` : clientKey(c);
    // One linked service identity carries many people's work, so it may get a larger budget.
    const budget = subject?.startsWith('service:') ? 'service' : 'person';
    const key = `${REDIS_PREFIX}${prefix}:${identity}`;

    try {
      await enforceRateLimit(stores[budget], key);
      // Recovery clears the health warning; lastErrorAt keeps the history.
      lastRateLimitError = null;
    } catch (error: unknown) {
      if (HiveError.is(error) && error.status === 429) {
        // Redis answered: a refusal clears the health warning as well.
        lastRateLimitError = null;
        return tooManyRequests(c, error);
      }
      lastRateLimitError = 'Redis unavailable for rate limiting';
      lastRateLimitErrorAt = new Date().toISOString();
      incMetric('rateLimiterFailures');
      if (opts.failClosed && process.env['NODE_ENV'] !== 'test') {
        return c.json(
          {
            error: 'RATE_LIMIT_UNAVAILABLE',
            message: 'Rate limiter is unavailable for this sensitive endpoint.',
          },
          503,
        );
      }
      // Redis unavailable: other routes are limited per process until it is back.
      try {
        await enforceRateLimit(fallbacks[budget], key);
      } catch (fallbackError: unknown) {
        if (HiveError.is(fallbackError) && fallbackError.status === 429) return tooManyRequests(c, fallbackError);
        throw fallbackError;
      }
    }

    return next();
  };
}

/** Per-minute budgets for one subject on the Ardent bridge. */
export const ARDENT_RATE_LIMITS = {
  /**
   * GET and HEAD: profile reads, polls, task and operation streams and artifact downloads. A Studio or
   * profile page reads several resources at once and polls tasks, so reads get a wide budget.
   */
  read: { max: 600, serviceMax: 3000 },
  /** Every other method: actions, New Agent, resume and Enable HiveMem change agents and stay tight. */
  action: { max: 60, serviceMax: 1200 },
} as const;

/**
 * The Ardent bridge limiter: reads and actions have separate budgets and buckets, so reading pages
 * quickly never uses up the budget for changing an agent, and the reverse.
 */
export function ardentRateLimitMiddleware(windowMs = 60_000): MiddlewareHandler {
  const read = rateLimitMiddleware({ windowMs, ...ARDENT_RATE_LIMITS.read, keyPrefix: 'rl:ardent-read' });
  const action = rateLimitMiddleware({ windowMs, ...ARDENT_RATE_LIMITS.action, keyPrefix: 'rl:ardent' });
  return (c, next) => (c.req.method === 'GET' || c.req.method === 'HEAD' ? read : action)(c, next);
}

/**
 * Per-minute ceilings for the console API areas that reach nodes, the assistant or the log store.
 * They sit far above what a person or a polling page produces (a page reads a handful of resources
 * and polls at most every few seconds), so they only stop a client that loops. Reads (GET, HEAD,
 * and the log query, which is a POST) and changes have separate budgets and buckets.
 */
export const CONSOLE_RATE_LIMITS = [
  { path: '/assistant/*', prefix: 'rl:assistant', read: 600, change: 120 },
  { path: '/files/*', prefix: 'rl:files', read: 240, change: 120 },
  // Agents admit and settle their own cron occurrences on a signed channel: no ceiling there.
  { path: '/cron/*', prefix: 'rl:cron', read: 600, change: 120, exempt: /^\/api\/v1\/cron\/managed-occurrences(?:\/|$)/ },
  { path: '/skills/*', prefix: 'rl:skills', read: 600, change: 120 },
  // An agent sends one batch every five seconds; the reader routes are queries and a live stream.
  { path: '/logs/*', prefix: 'rl:logs', read: 300, change: 600, readPosts: /^\/api\/v1\/logs\/query$/ },
] as const;

/** Mount `CONSOLE_RATE_LIMITS` on the v1 router. When Redis is unavailable they fall back to a per-process budget. */
export function mountConsoleRateLimits(router: { use: (path: string, handler: MiddlewareHandler) => unknown }, windowMs = 60_000): void {
  for (const area of CONSOLE_RATE_LIMITS) {
    const read = rateLimitMiddleware({ windowMs, max: area.read, keyPrefix: `${area.prefix}-read` });
    const change = rateLimitMiddleware({ windowMs, max: area.change, keyPrefix: area.prefix });
    const exempt = 'exempt' in area ? area.exempt : undefined;
    const readPosts = 'readPosts' in area ? area.readPosts : undefined;
    router.use(area.path, (c, next) => {
      if (exempt?.test(c.req.path)) return next();
      const isRead = c.req.method === 'GET' || c.req.method === 'HEAD' || Boolean(readPosts?.test(c.req.path));
      return (isRead ? read : change)(c, next);
    });
  }
}

export function getRateLimitHealth(): { status: 'pass' | 'warn'; message: string; lastErrorAt: string | null } {
  return {
    status: lastRateLimitError ? 'warn' : 'pass',
    message: lastRateLimitError ?? 'rate limiter available or not yet exercised',
    lastErrorAt: lastRateLimitErrorAt,
  };
}
