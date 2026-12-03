/**
 * Sign-in throttle for locally issued sessions (`POST /api/v1/auth/login`).
 *
 * Only failed attempts count. An attempt is refused before the password is checked when the same
 * client address has failed too often for that account, or too often for any account. Failures for
 * an account from other addresses never refuse anyone: they add a short, bounded delay to each
 * attempt for that account, so a person with the right password always gets in, and someone who
 * knows a user name cannot lock that account.
 *
 * State is in this process (the server runs as one process) and bounded; a restart clears it.
 */
import { createHash } from 'node:crypto';
import { addressKey } from '@hivemagnus/hive-common/rate-limit';

export interface SignInThrottleOptions {
  /** How long a failure counts. */
  windowMs?: number;
  /** Failures from one address for one account before that pair is refused. */
  pairLimit?: number;
  /** Failures from one address for any account before that address is refused. */
  addressLimit?: number;
  /** Failures for one account, from any address, that add no delay yet. */
  delayAfter?: number;
  /** Delay added per failure beyond `delayAfter`. */
  delayStepMs?: number;
  /** The most an attempt is ever delayed. */
  maxDelayMs?: number;
  maxKeys?: number;
  now?: () => number;
}

export interface SignInAttempt {
  /** Set when this attempt may not be checked now: seconds until the caller may try again. */
  retryAfterSeconds?: number;
  /** Which limit refused it. */
  refusedBy?: 'account-address' | 'address';
  /** Delay to apply before answering. Never more than `maxDelayMs`. */
  delayMs: number;
}

export interface SignInThrottle {
  /** Decide whether an attempt may be checked, before the password is looked at. */
  begin(account: string, address: string): SignInAttempt;
  /** Record the outcome. Returns the limit this failure filled, once, when it starts a refusal. */
  finish(account: string, address: string, succeeded: boolean): 'account-address' | 'address' | null;
  reset(): void;
}

export const SIGN_IN_THROTTLE_DEFAULTS = {
  windowMs: 15 * 60_000, pairLimit: 5, addressLimit: 50, delayAfter: 5, delayStepMs: 250, maxDelayMs: 2_000, maxKeys: 20_000,
} as const;

/** One IPv6 host owns a whole /64, so it is counted as one client. */
function clientOf(address: string): string {
  const value = address.trim();
  if (!value) return 'unknown';
  try { return addressKey(value, { ipv6PrefixLength: 64 }); } catch { return 'unknown'; }
}

function accountOf(account: string): string {
  return createHash('sha256').update(account.trim().toLowerCase()).digest('hex').slice(0, 32);
}

export function createSignInThrottle(options: SignInThrottleOptions = {}): SignInThrottle {
  const settings = { ...SIGN_IN_THROTTLE_DEFAULTS, ...options };
  const now = options.now ?? Date.now;
  /** Times of the failures that still count, oldest first. */
  const failures = new Map<string, number[]>();

  const recent = (key: string): number[] => {
    const cutoff = now() - settings.windowMs;
    const kept = (failures.get(key) ?? []).filter((at) => at > cutoff);
    if (kept.length > 0) failures.set(key, kept); else failures.delete(key);
    return kept;
  };
  const record = (key: string, limit: number): number => {
    if (!failures.has(key) && failures.size >= settings.maxKeys) {
      // Drop the keys whose failures no longer count; if all still do, drop the oldest tenth.
      for (const candidate of [...failures.keys()]) recent(candidate);
      if (failures.size >= settings.maxKeys) for (const candidate of [...failures.keys()].slice(0, Math.ceil(settings.maxKeys / 10))) failures.delete(candidate);
    }
    // More failures than the limit never need remembering.
    const kept = [...recent(key), now()].slice(-Math.max(limit, 1));
    failures.set(key, kept);
    return kept.length;
  };
  const retryAfter = (times: number[], limit: number): number | undefined => {
    if (times.length < limit) return undefined;
    // Refused until the oldest of the last `limit` failures leaves the window.
    const oldest = times[times.length - limit]!;
    return Math.max(1, Math.ceil((oldest + settings.windowMs - now()) / 1000));
  };
  const keys = (account: string, address: string) => {
    const client = clientOf(address);
    const id = accountOf(account);
    return { pair: `pair:${id}:${client}`, address: `address:${client}`, account: `account:${id}`, knownClient: client !== 'unknown' };
  };

  return {
    begin(account, address) {
      const key = keys(account, address);
      const pairWait = retryAfter(recent(key.pair), settings.pairLimit);
      if (pairWait !== undefined) return { retryAfterSeconds: pairWait, refusedBy: 'account-address', delayMs: 0 };
      // Callers whose address is unknown share one bucket, so only the per-account pair limit applies to them.
      const addressWait = key.knownClient ? retryAfter(recent(key.address), settings.addressLimit) : undefined;
      if (addressWait !== undefined) return { retryAfterSeconds: addressWait, refusedBy: 'address', delayMs: 0 };
      const elsewhere = recent(key.account).length - settings.delayAfter;
      return { delayMs: elsewhere > 0 ? Math.min(settings.maxDelayMs, elsewhere * settings.delayStepMs) : 0 };
    },
    finish(account, address, succeeded) {
      const key = keys(account, address);
      if (succeeded) {
        // The right password from this address ends its own count; other addresses keep theirs.
        failures.delete(key.pair);
        return null;
      }
      record(key.account, settings.delayAfter + Math.ceil(settings.maxDelayMs / settings.delayStepMs));
      const pair = record(key.pair, settings.pairLimit);
      const fromAddress = key.knownClient ? record(key.address, settings.addressLimit) : 0;
      if (pair === settings.pairLimit) return 'account-address';
      return key.knownClient && fromAddress === settings.addressLimit ? 'address' : null;
    },
    reset() { failures.clear(); },
  };
}

/** The throttle of this server's sign-in route. */
export const signInThrottle = createSignInThrottle();
