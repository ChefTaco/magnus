export const SSH_POOL_DEFAULTS: Readonly<{ idleMs: number; maxAgeMs: number; maxChannels: number; maxConnections: number; acquireTimeoutMs: number }>;
export class SshPoolClosedError extends Error { reason: string }
export interface PooledClient { end(): unknown; once(event: string, listener: (...args: unknown[]) => void): unknown; on(event: string, listener: (...args: unknown[]) => void): unknown }
export interface SshLease<C extends PooledClient = PooledClient> { client: C; reused: boolean; release(): void; discard(): void }
export interface SshPool {
  acquire<C extends PooledClient>(key: string, binding: string, open: () => Promise<C>): Promise<SshLease<C>>;
  close(key: string, reason?: string): void;
  closeAll(reason?: string): void;
  stats(): Record<string, { connections: number; channels: number; waiting: number }>;
}
export function sshBindingKey(binding: { installationId: string; nodeId: string; address: string; port: number; username: string; credential: string; hostKeySha256: string[] }): string;
export function createSshPool(options?: { idleMs?: number; maxAgeMs?: number; maxChannels?: number; maxConnections?: number; acquireTimeoutMs?: number; now?: () => number }): SshPool;
export function hermesSshPool(): SshPool;
export function openPooledChannel<C extends PooledClient, S extends { once?(event: 'close', listener: () => void): unknown }>(input: {
  acquire: () => Promise<SshLease<C>>;
  forward: (client: C) => Promise<S>;
}): Promise<{ stream: S; lease: SshLease<C>; release(): void }>;
