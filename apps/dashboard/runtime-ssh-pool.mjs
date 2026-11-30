/**
 * Reused SSH connections for the Hermes dashboard proxy.
 *
 * The console reaches each Hermes dashboard through an SSH forward to the node, as the restricted
 * proxy account with a pinned host key. Opening a connection per proxied request costs a TCP and
 * SSH handshake each time; the dashboard loads dozens of files and API calls at once. This pool
 * keeps a few connections per installation and opens one forwarded channel per request on them.
 *
 * What it keeps from a connection per request:
 * - **Pinning.** Every connection, including every reconnect, is opened by the caller's `open`,
 *   which verifies the host key against the pins of the current binding. A connection is only
 *   handed out for the exact binding it was opened with (installation, node, address, port,
 *   account, credential and pinned keys, see {@link sshBindingKey}): when any of them changes, the
 *   installation's connections are closed and the next request connects and verifies afresh. A
 *   connection is never re-pointed at another pin.
 * - **Revocation.** The caller re-reads the binding on every request (the Control API decides) and
 *   calls {@link SshPool.close} when it is refused, so a revoked binding closes the connections
 *   it had.
 * - **Admission.** Managed SSH work is still reserved and settled per request by the caller; the
 *   pool only carries the transport.
 *
 * Limits: at most `maxChannels` open channels per connection and `maxConnections` connections per
 * installation; a request beyond that waits for a free channel (up to `acquireTimeoutMs`). An
 * unused connection closes after `idleMs`. A connection older than `maxAgeMs` gets no new channels
 * and closes once its open ones end, so a connection never outlives a credential change on the
 * node by more than that. A connection that fails or closes is dropped; the next request opens a
 * new one.
 *
 * Plain ESM, kept on `globalThis` under a registered symbol so the route handlers' bundle and the
 * TLS wrapper's WebSocket bridge share one pool.
 */
export const SSH_POOL_DEFAULTS = Object.freeze({
  idleMs: 30_000,
  maxAgeMs: 5 * 60_000,
  maxChannels: 8,
  maxConnections: 4,
  acquireTimeoutMs: 15_000,
});

/** A connection the pool cannot hand out: its binding changed, it was closed or it failed. */
export class SshPoolClosedError extends Error {
  constructor(reason) {
    super(`SSH connection closed (${reason})`);
    this.reason = reason;
  }
}

const CREDENTIALS = Symbol.for('magnus.hermesSshPoolCredentials');
const MAX_CREDENTIALS = 16;

/**
 * A process-local number for a credential, so a binding key never contains (or a hash of) the
 * secret itself. Kept on `globalThis` like the pool, so every bundle numbers a credential the same.
 * @param {string} credential
 */
function credentialId(credential) {
  const holder = /** @type {Record<symbol, { ids: Map<string, number>, next: number }>} */ (/** @type {unknown} */ (globalThis));
  const store = (holder[CREDENTIALS] ??= { ids: new Map(), next: 0 });
  let id = store.ids.get(credential);
  if (id === undefined) {
    // Credentials rarely change; a forgotten one only gets a new number (and a new connection).
    if (store.ids.size >= MAX_CREDENTIALS) store.ids.delete(store.ids.keys().next().value);
    id = ++store.next;
    store.ids.set(credential, id);
  }
  return id;
}

/**
 * The binding a pooled connection is opened for. Two requests share a connection only when every
 * part is the same; the credential appears as a process-local number only.
 * @param {{ installationId: string, nodeId: string, address: string, port: number, username: string,
 *   credential: string, hostKeySha256: string[] }} binding
 */
export function sshBindingKey(binding) {
  const credential = credentialId(String(binding.credential ?? ''));
  return JSON.stringify([
    String(binding.installationId), String(binding.nodeId), String(binding.address), Number(binding.port),
    String(binding.username), credential, [...(binding.hostKeySha256 ?? [])].map(String).sort(),
  ]);
}

/**
 * @typedef {{ end(): unknown, once(event: 'close' | 'error', listener: (...args: unknown[]) => void): unknown }} PooledClient
 * @typedef {{ client: PooledClient, reused: boolean, release(): void, discard(): void }} SshLease
 */

/**
 * @param {{ idleMs?: number, maxAgeMs?: number, maxChannels?: number, maxConnections?: number,
 *   acquireTimeoutMs?: number, now?: () => number }} [options]
 */
export function createSshPool(options = {}) {
  const settings = { ...SSH_POOL_DEFAULTS, ...options };
  const now = options.now ?? Date.now;
  /** @type {Map<string, { binding: string, connections: Set<any>, opening: number, waiters: any[] }>} */
  const groups = new Map();

  function groupFor(key, binding) {
    let group = groups.get(key);
    if (group && group.binding !== binding) {
      closeGroup(key, 'binding_changed');
      group = undefined;
    }
    if (!group) {
      group = { binding, connections: new Set(), opening: 0, waiters: [], dead: false };
      groups.set(key, group);
    }
    return group;
  }

  function usable(connection) {
    return !connection.closed && !connection.retired && now() - connection.createdAt < settings.maxAgeMs
      && connection.channels < settings.maxChannels;
  }

  function closeConnection(connection, reason) {
    if (connection.closed) return;
    connection.closed = true;
    connection.reason = reason;
    clearTimeout(connection.idleTimer);
    connection.group.connections.delete(connection);
    try { connection.client.end(); } catch {}
    wake(connection.group);
    prune(connection.key, connection.group);
  }

  /** Forget a group with nothing open, opening or waiting. */
  function prune(key, group) {
    if (group.connections.size === 0 && group.opening === 0 && group.waiters.length === 0 && groups.get(key) === group) {
      groups.delete(key);
    }
  }

  function closeGroup(key, reason) {
    const group = groups.get(key);
    if (!group) return;
    groups.delete(key);
    group.dead = true;
    for (const waiter of group.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new SshPoolClosedError(reason));
    }
    for (const connection of [...group.connections]) closeConnection(connection, reason);
  }

  function lease(connection, reused) {
    connection.channels += 1;
    clearTimeout(connection.idleTimer);
    let done = false;
    const finish = (discard) => {
      if (done) return;
      done = true;
      connection.channels -= 1;
      if (discard) connection.retired = true;
      if (connection.closed) return;
      if (connection.channels > 0) { wake(connection.group); return; }
      if (connection.retired || now() - connection.createdAt >= settings.maxAgeMs) {
        closeConnection(connection, discard ? 'discarded' : 'max_age');
        return;
      }
      connection.idleTimer = setTimeout(() => closeConnection(connection, 'idle'), settings.idleMs);
      connection.idleTimer.unref?.();
      wake(connection.group);
    };
    return { client: connection.client, reused, release: () => finish(false), discard: () => finish(true) };
  }

  /** Hand a free channel to the oldest waiter, or let it open a connection. */
  function wake(group) {
    while (!group.dead && group.waiters.length) {
      const free = [...group.connections].find(usable);
      if (free) {
        const waiter = group.waiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(lease(free, true));
        continue;
      }
      if (group.connections.size + group.opening < settings.maxConnections) {
        const waiter = group.waiters.shift();
        clearTimeout(waiter.timer);
        openConnection(group, waiter.key, waiter.open).then(waiter.resolve, (error) => {
          waiter.reject(error);
          wake(group);
          prune(waiter.key, group);
        });
        continue;
      }
      return;
    }
  }

  async function openConnection(group, key, open) {
    group.opening += 1;
    let client;
    try {
      client = await open();
    } finally {
      group.opening -= 1;
    }
    const connection = { key, group, client, channels: 0, createdAt: now(), idleTimer: undefined, closed: false, retired: false, reason: null };
    const lost = () => closeConnection(connection, 'connection_lost');
    client.once('close', lost);
    // `on`, not `once`: a second 'error' without a listener would throw.
    client.on('error', lost);
    if (group.dead || groups.get(key) !== group) {
      // The binding changed or the pool was closed while this connection was opening.
      closeConnection(connection, 'binding_changed');
      throw new SshPoolClosedError('binding_changed');
    }
    group.connections.add(connection);
    const opened = lease(connection, false);
    // Requests that waited for this connection to open share it.
    wake(group);
    return opened;
  }

  return {
    /**
     * A channel slot on a connection for `key` opened with exactly `binding`. `open` opens and
     * verifies a new connection; it runs only when no pooled one is free.
     * @param {string} key  one per installation
     * @param {string} binding  {@link sshBindingKey}
     * @param {() => Promise<PooledClient>} open
     * @returns {Promise<SshLease>}
     */
    acquire(key, binding, open) {
      const group = groupFor(key, binding);
      const free = [...group.connections].find(usable);
      if (free) return Promise.resolve(lease(free, true));
      // A burst waits for the connection being opened rather than opening one each.
      const opensSoon = group.opening > 0 && group.waiters.length + 1 < group.opening * settings.maxChannels;
      if (!opensSoon && group.connections.size + group.opening < settings.maxConnections) {
        return openConnection(group, key, open).catch((error) => {
          wake(group);
          prune(key, group);
          throw error;
        });
      }
      return new Promise((resolve, reject) => {
        const waiter = { key, open, resolve, reject, timer: undefined };
        waiter.timer = setTimeout(() => {
          const at = group.waiters.indexOf(waiter);
          if (at >= 0) group.waiters.splice(at, 1);
          prune(key, group);
          reject(new Error('Timed out waiting for a free SSH channel'));
        }, settings.acquireTimeoutMs);
        waiter.timer.unref?.();
        group.waiters.push(waiter);
      });
    },
    /** Close every connection for `key` (a revoked or refused binding). Open channels end with them. */
    close(key, reason = 'closed') {
      closeGroup(key, reason);
    },
    /** Close every connection (shutdown). */
    closeAll(reason = 'closed') {
      for (const key of [...groups.keys()]) closeGroup(key, reason);
    },
    /** Open connections and channels per key (tests and diagnostics). */
    stats() {
      return Object.fromEntries([...groups].map(([key, group]) => [key, {
        connections: group.connections.size,
        channels: [...group.connections].reduce((sum, connection) => sum + connection.channels, 0),
        waiting: group.waiters.length,
      }]));
    },
  };
}

const SHARED = Symbol.for('magnus.hermesSshPool');

/** The process-wide pool for Hermes dashboard traffic (HTTP routes and the WebSocket bridge). */
export function hermesSshPool() {
  const holder = /** @type {Record<symbol, ReturnType<typeof createSshPool>>} */ (/** @type {unknown} */ (globalThis));
  return (holder[SHARED] ??= createSshPool());
}

/**
 * Open a forwarded channel on a pooled connection. When the channel cannot be opened because the
 * connection itself is gone (no answer from the server, unlike a refusal such as "connection
 * refused", which carries the server's numeric `reason`), that connection is retired and, if it
 * was a reused one that died without telling us, the channel is tried once on a new connection.
 * The lease is released when the channel closes, or by the returned `release`.
 * @param {{ acquire: () => Promise<SshLease>, forward: (client: any) => Promise<any> }} input
 */
export async function openPooledChannel({ acquire, forward }) {
  for (let attempt = 0; ; attempt += 1) {
    const lease = await acquire();
    let stream;
    try {
      stream = await forward(lease.client);
    } catch (error) {
      const refusedByServer = typeof (/** @type {any} */ (error))?.reason === 'number';
      if (refusedByServer) {
        lease.release();
        throw error;
      }
      lease.discard();
      if (lease.reused && attempt === 0) continue;
      throw error;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.release();
    };
    stream.once?.('close', release);
    return { stream, lease, release };
  }
}
