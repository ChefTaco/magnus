/**
 * Who a request is running for, carried through everything the request starts.
 *
 * The authentication middleware puts the authenticated caller here. Code far from the route (the
 * place a request to an agent is signed, the place a command is queued) reads it to apply a rule
 * that depends on the caller's role, without every call site having to pass the caller along.
 * Work the server starts on its own (timers, queue workers, start-up) has no caller.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { UserRole } from '../types/index.js';

export interface Caller {
  userId: string;
  role: UserRole;
}

const storage = new AsyncLocalStorage<Caller>();

/** Run `work`, and everything it awaits or starts, for `caller`. */
export function runWithCaller<T>(caller: Caller, work: () => T): T {
  return storage.run({ userId: caller.userId, role: caller.role }, work);
}

/** The caller this code runs for, or undefined for the server's own work. */
export function currentCaller(): Caller | undefined {
  return storage.getStore();
}

/**
 * Run `work` as the server's own, without the caller of the surrounding request. For work whose
 * authority is not the caller's role: a decision signed by an approver that a relay only delivers.
 */
export function runAsServer<T>(work: () => T): T {
  return storage.exit(work);
}
