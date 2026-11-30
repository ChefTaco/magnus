import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGracefulShutdown, shutdownExitCode, SIGNAL_EXIT_CODES } from '../../runtime-shutdown.mjs';
import { serverExitStatus } from '../../bin/magnus-ui.mjs';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

function fakeProcess() {
  const exit = vi.fn();
  const proc = Object.assign(new EventEmitter(), { exit: exit as (code?: number) => void, realExit: exit });
  return proc;
}

function install(proc: ReturnType<typeof fakeProcess>, graceMs = 10_000) {
  return installGracefulShutdown({ proc: proc as unknown as NodeJS.Process, graceMs, log: quiet as unknown as Console });
}

const flush = () => new Promise((done) => setImmediate(done));

afterEach(() => {
  vi.useRealTimers();
});

describe('console graceful shutdown', () => {
  it('turns the framework signal exit code into 0 only after a requested stop', () => {
    expect(SIGNAL_EXIT_CODES).toEqual({ SIGINT: 130, SIGTERM: 143 });
    expect(shutdownExitCode(143, null)).toBe(143);
    expect(shutdownExitCode(1, null)).toBe(1);
    expect(shutdownExitCode(143, 'SIGTERM')).toBe(0);
    expect(shutdownExitCode(130, 'SIGINT')).toBe(0);
    expect(shutdownExitCode(undefined, 'SIGTERM')).toBe(0);
    // A crash during shutdown, or the other signal's code, is still reported.
    expect(shutdownExitCode(1, 'SIGTERM')).toBe(1);
    expect(shutdownExitCode(130, 'SIGTERM')).toBe(130);
  });

  it('runs every closer once and lets the framework finish its drain with exit 0', async () => {
    const proc = fakeProcess();
    const shutdown = install(proc);
    const closer = vi.fn();
    shutdown.addCloser(closer);
    // The framework's own handler, registered after ours, drains and exits 128 + 15.
    // Like the framework, it ignores a duplicate signal.
    let draining = false;
    proc.on('SIGTERM', () => {
      if (draining) return;
      draining = true;
      setImmediate(() => proc.exit(143));
    });
    proc.emit('SIGTERM', 'SIGTERM');
    proc.emit('SIGTERM', 'SIGTERM');
    await flush();
    await flush();
    expect(shutdown.stopping()).toBe('SIGTERM');
    expect(closer).toHaveBeenCalledTimes(1);
    expect(proc.realExit).toHaveBeenCalledTimes(1);
    expect(proc.realExit).toHaveBeenCalledWith(0);
  });

  it('keeps exit codes unrelated to a stop', () => {
    const proc = fakeProcess();
    install(proc);
    proc.exit(1);
    expect(proc.realExit).toHaveBeenCalledWith(1);
  });

  it('exits 0 by itself when nothing else handles the stop signal yet', async () => {
    const proc = fakeProcess();
    const shutdown = install(proc);
    const closer = vi.fn(async () => { throw new Error('already closed'); });
    shutdown.addCloser(closer);
    proc.emit('SIGINT', 'SIGINT');
    await flush();
    expect(closer).toHaveBeenCalledWith('SIGINT');
    expect(proc.realExit).toHaveBeenCalledWith(0);
  });

  it('exits 0 when the drain does not finish within the grace period', async () => {
    vi.useFakeTimers();
    const proc = fakeProcess();
    const shutdown = install(proc, 5_000);
    shutdown.addCloser(() => new Promise(() => {}));
    proc.on('SIGTERM', () => {});
    proc.emit('SIGTERM', 'SIGTERM');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(proc.realExit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.realExit).toHaveBeenCalledWith(0);
  });

  it('a real process that drains like the framework exits 0 on SIGTERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magnus-ui-shutdown-'));
    const script = join(dir, 'server.mjs');
    const moduleUrl = pathToFileURL(resolve(__dirname, '../../runtime-shutdown.mjs')).href;
    writeFileSync(script, [
      `import http from 'node:http';`,
      `import { installGracefulShutdown } from ${JSON.stringify(moduleUrl)};`,
      `const shutdown = installGracefulShutdown({ log: { log() {}, warn() {}, error() {} } });`,
      `const server = http.createServer((req, res) => res.end('ok'));`,
      `shutdown.addCloser(() => new Promise((done) => setTimeout(done, 20)));`,
      // What the Next.js standalone server does on SIGTERM.
      `process.on('SIGTERM', () => server.close(() => process.exit(143)));`,
      `server.listen(0, '127.0.0.1', () => console.log('ready'));`,
    ].join('\n'));
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((ready) => child.stdout.on('data', (data: Buffer) => { if (data.toString().includes('ready')) ready(); }));
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((done) => child.on('exit', (code, signal) => done([code, signal])));
    child.kill('SIGTERM');
    await expect(exited).resolves.toEqual([0, null]);
  });
});

describe('magnus-ui start exit status', () => {
  it('reports a requested stop as success and everything else as before', () => {
    expect(serverExitStatus(143, null, 'SIGTERM')).toBe(0);
    expect(serverExitStatus(0, null, 'SIGTERM')).toBe(0);
    expect(serverExitStatus(null, 'SIGTERM', 'SIGTERM')).toBe(0);
    expect(serverExitStatus(130, null, 'SIGINT')).toBe(0);
    expect(serverExitStatus(1, null, 'SIGTERM')).toBe(1);
    expect(serverExitStatus(null, 'SIGKILL', 'SIGTERM')).toBe(1);
    expect(serverExitStatus(143, null, null)).toBe(143);
    expect(serverExitStatus(null, 'SIGTERM', null)).toBe(1);
    expect(serverExitStatus(0, null, null)).toBe(0);
  });
});
