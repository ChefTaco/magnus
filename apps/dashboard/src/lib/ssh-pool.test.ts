import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ssh2 from 'ssh2';
import { createSshPool, openPooledChannel, SshPoolClosedError, sshBindingKey } from '../../runtime-ssh-pool.mjs';
import { openHermesChannel } from '../../runtime-hermes-ssh.mjs';
import { sshHostKeyFingerprint } from '../../runtime-host-key.mjs';

class FakeClient extends EventEmitter {
  end = vi.fn(() => { this.emit('close'); });
}

const binding = (overrides: Partial<Parameters<typeof sshBindingKey>[0]> = {}) => sshBindingKey({
  installationId: 'installation-fixture', nodeId: 'node-fixture', address: '192.0.2.10', port: 22,
  username: 'magnus-proxy', credential: 'fixture-key', hostKeySha256: ['SHA256:fixture-a'], ...overrides,
});

afterEach(() => { vi.useRealTimers(); });

describe('SSH connection pool', () => {
  it('reuses one connection for requests to the same binding, up to its channel limit', async () => {
    const pool = createSshPool({ maxChannels: 2, maxConnections: 2 });
    const open = vi.fn(async () => new FakeClient());
    const a = await pool.acquire('k', binding(), open);
    const b = await pool.acquire('k', binding(), open);
    expect(open).toHaveBeenCalledTimes(1);
    expect(a.client).toBe(b.client);
    expect([a.reused, b.reused]).toEqual([false, true]);
    // A third concurrent request opens the second connection; a fourth waits for a free channel.
    const c = await pool.acquire('k', binding(), open);
    expect(open).toHaveBeenCalledTimes(2);
    expect(c.client).not.toBe(a.client);
    await pool.acquire('k', binding(), open);
    const waiting = pool.acquire('k', binding(), open);
    expect(pool.stats()['k']).toEqual({ connections: 2, channels: 4, waiting: 1 });
    a.release();
    await expect(waiting).resolves.toMatchObject({ client: a.client, reused: true });
    expect(open).toHaveBeenCalledTimes(2);
    pool.closeAll();
  });

  it('closes an unused connection after the idle timeout', async () => {
    vi.useFakeTimers();
    const pool = createSshPool({ idleMs: 1_000 });
    const client = new FakeClient();
    const lease = await pool.acquire('k', binding(), async () => client);
    lease.release();
    await vi.advanceTimersByTimeAsync(999);
    expect(client.end).not.toHaveBeenCalled();
    // Used again before the timeout: the timer starts over.
    const again = await pool.acquire('k', binding(), async () => new FakeClient());
    expect(again.client).toBe(client);
    again.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.end).toHaveBeenCalledOnce();
    expect(pool.stats()).toEqual({});
  });

  it('opens a new connection after one failed or closed, and never hands out a closed one', async () => {
    const pool = createSshPool();
    const first = new FakeClient();
    const second = new FakeClient();
    const open = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('connect refused')).mockResolvedValueOnce(second);
    const lease = await pool.acquire('k', binding(), open);
    first.emit('error', new Error('connection reset'));
    // A second error must not throw (the listener stays).
    first.emit('error', new Error('again'));
    lease.release();
    await expect(pool.acquire('k', binding(), open)).rejects.toThrow('connect refused');
    const next = await pool.acquire('k', binding(), open);
    expect(next.client).toBe(second);
    expect(open).toHaveBeenCalledTimes(3);
    pool.closeAll();
  });

  it('closes the connections of a binding that changed, and of a refused one', async () => {
    const pool = createSshPool();
    const pinnedA = new FakeClient();
    const lease = await pool.acquire('k', binding(), async () => pinnedA);
    // The Control API now pins another host key: the connection verified against the old pin is
    // closed, never reused, and the new one is opened (and verified) for the new pin.
    const pinnedB = new FakeClient();
    const open = vi.fn(async () => pinnedB);
    const next = await pool.acquire('k', binding({ hostKeySha256: ['SHA256:fixture-b'] }), open);
    expect(pinnedA.end).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(next.client).toBe(pinnedB);
    lease.release();
    // Every part of the binding counts: address, port, account, credential.
    for (const change of [{ address: '192.0.2.11' }, { port: 2222 }, { username: 'deploy' }, { credential: 'rotated-key' }]) {
      expect(binding(change)).not.toBe(binding({ hostKeySha256: ['SHA256:fixture-b'] }));
    }
    expect(binding({ hostKeySha256: ['SHA256:b', 'SHA256:a'] })).toBe(binding({ hostKeySha256: ['SHA256:a', 'SHA256:b'] }));
    expect(binding()).not.toContain('fixture-key');
    // A revoked binding closes what is open.
    pool.close('k', 'destination_denied');
    expect(pinnedB.end).toHaveBeenCalledOnce();
    expect(pool.stats()).toEqual({});
  });

  it('rejects waiters when the connections are closed, and retires old connections', async () => {
    let clock = 0;
    const pool = createSshPool({ maxChannels: 1, maxConnections: 1, maxAgeMs: 1_000, now: () => clock });
    const client = new FakeClient();
    const lease = await pool.acquire('k', binding(), async () => client);
    const waiting = pool.acquire('k', binding(), async () => new FakeClient());
    pool.close('k', 'destination_denied');
    await expect(waiting).rejects.toBeInstanceOf(SshPoolClosedError);
    lease.release();
    expect(pool.stats()).toEqual({});

    const aging = createSshPool({ maxAgeMs: 1_000, now: () => clock });
    const old = new FakeClient();
    const first = await aging.acquire('k', binding(), async () => old);
    clock = 1_000;
    const fresh = new FakeClient();
    const second = await aging.acquire('k', binding(), async () => fresh);
    expect(second.client).toBe(fresh);
    first.release();
    expect(old.end).toHaveBeenCalledOnce();
    second.release();
    aging.closeAll();
  });

  it('retries a channel once on a new connection when a reused one is dead, but not a refusal', async () => {
    const pool = createSshPool();
    const dead = new FakeClient();
    (await pool.acquire('k', binding(), async () => dead)).release();
    const fresh = new FakeClient();
    const forward = vi.fn(async (client: FakeClient) => {
      if (client === dead) throw new Error('Not connected');
      return Object.assign(new EventEmitter(), { client });
    });
    const channel = await openPooledChannel({ acquire: () => pool.acquire('k', binding(), async () => fresh), forward });
    expect(forward).toHaveBeenCalledTimes(2);
    expect(channel.lease.client).toBe(fresh);
    expect(dead.end).toHaveBeenCalledOnce();
    // The server answered (it refused the destination): the connection is fine and kept.
    const refused = Object.assign(new Error('(SSH) Channel open failure: Connection refused'), { reason: 2 });
    await expect(openPooledChannel({ acquire: () => pool.acquire('k', binding(), async () => new FakeClient()), forward: async () => { throw refused; } })).rejects.toBe(refused);
    expect(fresh.end).not.toHaveBeenCalled();
    // The slot is returned when the channel closes.
    channel.stream.emit('close');
    expect(pool.stats()['k']).toMatchObject({ channels: 0 });
    pool.closeAll();
  });
});

describe('Hermes channels over a real SSH server', () => {
  const { Server, utils } = ssh2;
  const servers: InstanceType<typeof Server>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  function fingerprint(publicKey: string) {
    const parsed = utils.parseKey(publicKey);
    if (parsed instanceof Error) throw parsed;
    return sshHostKeyFingerprint(parsed.getPublicSSH());
  }

  /** A node: accepts the proxy account and answers every forwarded channel with `pong`. */
  async function startNode(port = 0) {
    const hostKey = utils.generateKeyPairSync('ed25519');
    const clients: ssh2.Connection[] = [];
    const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
      clients.push(client);
      client.on('error', () => undefined);
      client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'magnus-proxy' && ctx.password === 'fixture-password' ? ctx.accept() : ctx.reject(['password'])));
      client.on('ready', () => client.on('tcpip', (accept) => { const channel = accept(); channel.end('pong'); }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', () => done()));
    return { server, clients, port: (server.address() as AddressInfo).port, pin: fingerprint(hostKey.public) };
  }

  const installation = (sshPort: number) => ({ id: 'installation-fixture', nodeId: 'node-fixture', hostname: 'node-1.example.com', sshPort });

  async function request(pool: ReturnType<typeof createSshPool>, sshPort: number, pin: string) {
    const channel = await openHermesChannel({
      installation: installation(sshPort), approved: { address: '127.0.0.1', authorization: { hostKeySha256: [pin] } },
      target: { address: '127.0.0.1', port: 9119 }, transport: 'http', correlationId: 'fixture', pool,
    });
    const chunks: Buffer[] = [];
    await new Promise((done) => { channel.stream.on('data', (chunk: Buffer) => chunks.push(chunk)); channel.stream.on('close', done); });
    return Buffer.concat(chunks).toString();
  }

  process.env['DASHBOARD_SSH_USERNAME'] = 'magnus-proxy';
  process.env['DASHBOARD_SSH_PASSWORD'] = 'fixture-password';

  it('carries many requests on one verified connection and closes it when idle', async () => {
    const node = await startNode();
    const pool = createSshPool({ idleMs: 200 });
    expect(await Promise.all([1, 2, 3].map(() => request(pool, node.port, node.pin)))).toEqual(['pong', 'pong', 'pong']);
    expect(await request(pool, node.port, node.pin)).toBe('pong');
    expect(node.clients).toHaveLength(1);
    await vi.waitFor(() => expect(pool.stats()).toEqual({}), { timeout: 2_000 });
    expect(await request(pool, node.port, node.pin)).toBe('pong');
    expect(node.clients).toHaveLength(2);
    pool.closeAll();
  });

  it('reconnects after the node dropped the connection', async () => {
    const node = await startNode();
    const pool = createSshPool();
    expect(await request(pool, node.port, node.pin)).toBe('pong');
    node.clients[0]!.end();
    await vi.waitFor(() => expect(pool.stats()).toEqual({}), { timeout: 2_000 });
    expect(await request(pool, node.port, node.pin)).toBe('pong');
    expect(node.clients).toHaveLength(2);
    pool.closeAll();
  });

  it('never accepts a host key that differs from the pin, on a reconnect either', async () => {
    const node = await startNode();
    const pool = createSshPool();
    expect(await request(pool, node.port, node.pin)).toBe('pong');
    // The node comes back on the same address with another host key, the pin unchanged.
    node.clients[0]!.end();
    await new Promise((done) => node.server.close(done));
    await vi.waitFor(() => expect(pool.stats()).toEqual({}), { timeout: 2_000 });
    const impostor = await startNode(node.port);
    await expect(request(pool, node.port, node.pin)).rejects.toThrow();
    expect(pool.stats()).toEqual({});
    // Only a binding that pins the new key (decided by the Control API) connects.
    expect(await request(pool, node.port, impostor.pin)).toBe('pong');
    pool.closeAll();
  });
});
