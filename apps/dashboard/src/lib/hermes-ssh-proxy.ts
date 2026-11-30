import { beginManagedSshWork, observeManagedSshEnd } from '../../runtime-resource-participant.mjs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { ClientChannel } from 'ssh2';
import type { NextRequest } from 'next/server';
import type { HermesInstallation } from '@/types/orchestra';
import { resolveApprovedHermesSshTarget, resolveHermesDashboardForwardTarget } from '../../runtime-hermes-security.mjs';
import { recordHermesSecurityEvent } from '../../runtime-hermes-security-events.mjs';
import { closeHermesConnections, openHermesChannel } from '../../runtime-hermes-ssh.mjs';

/** The most a buffered Hermes response may carry; a larger one is refused while it is read. */
export const MAX_HERMES_RESPONSE_BYTES = 16 * 1024 * 1024;

/** A Hermes response exceeded MAX_HERMES_RESPONSE_BYTES (declared or streamed). */
export class HermesResponseTooLarge extends Error {
  constructor() { super('Hermes response exceeds the proxy limit'); }
}

/**
 * Collect a response body up to `limitBytes`. A larger declared length is refused before any
 * byte is read, and a body that grows past the limit stops the request at once.
 */
function collectLimited(
  request: { destroy(error?: Error): unknown },
  response: { headers: IncomingHttpHeaders; on(event: 'data', listener: (chunk: Buffer) => void): unknown },
  limitBytes: number,
  reject: (error: Error) => void,
): Buffer[] | null {
  if (Number(response.headers['content-length']) > limitBytes) {
    const error = new HermesResponseTooLarge();
    request.destroy(error);
    reject(error);
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  response.on('data', (chunk: Buffer) => {
    if (size > limitBytes) return;
    size += chunk.length;
    if (size > limitBytes) {
      chunks.length = 0;
      const error = new HermesResponseTooLarge();
      request.destroy(error);
      reject(error);
      return;
    }
    chunks.push(chunk);
  });
  return chunks;
}

export interface HermesSshHttpResponse {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * A forwarded channel to `port` on the installation's node for one request, on a pooled SSH
 * connection (`runtime-ssh-pool.mjs`). The approved binding is re-read and the managed SSH work is
 * reserved for every request; a refused binding closes the installation's pooled connections.
 * `done` settles the work and returns the channel's slot.
 */
async function openChannel(installation: HermesInstallation, port: number, dashboard: boolean): Promise<{ stream: ClientChannel; done: () => void }> {
  let target: Awaited<ReturnType<typeof resolveApprovedHermesSshTarget>>;
  let forward: { address: string; port: number };
  const correlationId = crypto.randomUUID();
  try {
    target = await resolveApprovedHermesSshTarget(installation);
    forward = dashboard ? resolveHermesDashboardForwardTarget(installation, target) : { address: '127.0.0.1', port };
  } catch (error) {
    closeHermesConnections(installation, 'destination_denied');
    recordHermesSecurityEvent({
      type: 'blocked_destination',
      correlationId,
      installationId: installation.id,
      nodeId: installation.nodeId,
      hostname: installation.hostname,
      reason: error instanceof Error ? error.message : 'destination_denied',
      transport: 'http',
    });
    throw new Error(`Hermes SSH destination denied (correlation ${correlationId})`, { cause: error });
  }

  let work: Awaited<ReturnType<typeof beginManagedSshWork>>;
  try {
    work = await beginManagedSshWork(installation.hostname, 'hermes-http');
  } catch (error) {
    // No new SSH work is admitted (a resource drain, for one): keep no idle connection open either.
    closeHermesConnections(installation, 'admission_refused');
    throw error;
  }
  let channel: Awaited<ReturnType<typeof openHermesChannel>>;
  try {
    channel = await openHermesChannel({ installation, approved: target, target: forward, transport: 'http', correlationId });
  } catch (error) {
    observeManagedSshEnd(work);
    throw error;
  }
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    observeManagedSshEnd(work);
    try { channel.stream.destroy?.(); } catch {}
    channel.release();
  };
  channel.stream.once?.('close', done);
  return { stream: channel.stream as unknown as ClientChannel, done };
}

function requestHeadersFrom(req: NextRequest, port: number, extraHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    host: `127.0.0.1:${port}`,
    connection: 'close',
    'accept-encoding': 'identity',
    'x-forwarded-host': req.headers.get('host') ?? 'magnus',
    'x-forwarded-proto': req.nextUrl.protocol.replace(':', ''),
  };

  for (const name of ['accept', 'content-type', 'user-agent', 'origin', 'referer']) {
    const value = req.headers.get(name);
    // A sandboxed (opaque-origin) dashboard sends `Origin: null`; it means nothing upstream.
    if (value && !(name === 'origin' && value === 'null')) headers[name] = value;
  }

  return { ...headers, ...(extraHeaders ?? {}) };
}

export async function requestHermesDashboardOverSsh(params: {
  installation: HermesInstallation;
  req: NextRequest;
  upstreamPath: string;
  search: string;
  body?: string;
  headers?: Record<string, string>;
}): Promise<HermesSshHttpResponse> {
  const { stream, done } = await openChannel(params.installation, params.installation.dashboardPort, true);

  try {
    return await new Promise<HermesSshHttpResponse>((resolvePromise, reject) => {
      const request = httpRequest({
        host: '127.0.0.1',
        port: params.installation.dashboardPort,
        path: `${params.upstreamPath}${params.search ? `?${params.search}` : ''}`,
        method: params.req.method,
        headers: requestHeadersFrom(params.req, params.installation.dashboardPort, params.headers),
        createConnection: () => stream,
        timeout: 30_000,
      }, (response) => {
        const chunks = collectLimited(request, response, MAX_HERMES_RESPONSE_BYTES, reject);
        if (!chunks) return;
        response.on('end', () => {
          resolvePromise({
            status: response.statusCode ?? 502,
            statusText: response.statusMessage ?? '',
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      });

      request.on('timeout', () => {
        request.destroy(new Error('Hermes dashboard request timed out'));
      });
      request.on('error', reject);

      if (params.body) request.write(params.body);
      request.end();
    });
  } finally {
    done();
  }
}


export async function requestHermesLocalHttpOverSsh(params: {
  installation: HermesInstallation;
  port: number;
  req: NextRequest;
  upstreamPath: string;
  search: string;
  body?: string;
  headers?: Record<string, string>;
}): Promise<HermesSshHttpResponse> {
  const { stream, done } = await openChannel(params.installation, params.port, false);

  try {
    return await new Promise<HermesSshHttpResponse>((resolvePromise, reject) => {
      const request = httpRequest({
        host: '127.0.0.1',
        port: params.port,
        path: `${params.upstreamPath}${params.search ? `?${params.search}` : ''}`,
        method: params.req.method,
        headers: requestHeadersFrom(params.req, params.port, params.headers),
        createConnection: () => stream,
        timeout: 120_000,
      }, (response) => {
        const chunks = collectLimited(request, response, MAX_HERMES_RESPONSE_BYTES, reject);
        if (!chunks) return;
        response.on('end', () => {
          resolvePromise({
            status: response.statusCode ?? 502,
            statusText: response.statusMessage ?? '',
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      });

      request.on('timeout', () => {
        request.destroy(new Error('Hermes local service request timed out'));
      });
      request.on('error', reject);

      if (params.body) request.write(params.body);
      request.end();
    });
  } finally {
    done();
  }
}

export async function streamHermesLocalHttpOverSsh(params: {
  installation: HermesInstallation;
  port: number;
  req: NextRequest;
  upstreamPath: string;
  search: string;
  body?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; statusText: string; headers: IncomingHttpHeaders; body: ReadableStream<Uint8Array> }> {
  const { stream, done } = await openChannel(params.installation, params.port, false);

  return await new Promise((resolvePromise, reject) => {
    let settled = false;
    const request = httpRequest({
      host: '127.0.0.1',
      port: params.port,
      path: `${params.upstreamPath}${params.search ? `?${params.search}` : ''}`,
      method: params.req.method,
      headers: requestHeadersFrom(params.req, params.port, params.headers),
      createConnection: () => stream,
      timeout: 0,
    }, (response) => {
      settled = true;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          response.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => {
            controller.close();
            done();
          });
          response.on('error', (err) => {
            controller.error(err);
            done();
          });
        },
        cancel() {
          request.destroy();
          done();
        },
      });
      resolvePromise({
        status: response.statusCode ?? 502,
        statusText: response.statusMessage ?? '',
        headers: response.headers,
        body,
      });
    });

    request.on('error', (err) => {
      done();
      if (!settled) reject(err);
    });

    if (params.body) request.write(params.body);
    request.end();
  });
}
