import type { Duplex } from 'node:stream';
import type { SshPool } from './runtime-ssh-pool.mjs';

export interface HermesChannel {
  stream: Duplex & { setNoDelay(): unknown; setKeepAlive(): unknown; setTimeout(): unknown };
  lease: { reused: boolean };
  release(): void;
}

export function hermesPoolKey(installation: { id: string; nodeId: string | null }): string;
export function closeHermesConnections(installation: { id: string; nodeId: string | null }, reason: string): void;
export function openHermesChannel(input: {
  installation: { id: string; nodeId: string | null; hostname: string; sshPort?: number | null };
  approved: { address: string; authorization: { hostKeySha256: string[] } };
  target: { address: string; port: number };
  transport: 'http' | 'websocket';
  correlationId: string;
  pool?: SshPool;
}): Promise<HermesChannel>;
