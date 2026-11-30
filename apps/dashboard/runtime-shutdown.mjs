/**
 * Graceful shutdown for the console's TLS wrapper.
 *
 * The Next.js standalone server already stops accepting requests and drains the pending ones on
 * SIGINT and SIGTERM, but it then exits with 128 + the signal number (130 or 143). A service
 * manager reads that as a failure: `systemctl stop` would leave the unit "failed". The wrapper
 * installs this before it loads the standalone server so that:
 *
 * - connections the framework does not own (the Hermes WebSocket bridge, pooled SSH clients) are
 *   closed on the first stop signal, so the framework's drain is not held open by them;
 * - the framework's signal exit code after a requested stop becomes 0, and every other exit code
 *   (a crash during shutdown, a startup failure) is kept;
 * - a stop that arrives before the framework registered its own handler, or a drain that does
 *   not finish within the grace period, still ends the process with 0.
 */

/** The exit code a process conventionally reports after the signal: 128 + its number. */
export const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 });

/** How long the framework may drain before the process exits anyway. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

/**
 * Exit status for a requested stop. `code` is what the process is exiting with, `signal` the stop
 * signal that started the shutdown (null when none did).
 *
 * @param {number | null | undefined} code
 * @param {string | null} signal
 * @returns {number | null | undefined}
 */
export function shutdownExitCode(code, signal) {
  if (!signal) return code;
  if (code === undefined || code === null || code === 0 || code === SIGNAL_EXIT_CODES[signal]) return 0;
  return code;
}

/**
 * Install the stop handlers on `proc` (the process). Register this before any other SIGINT or
 * SIGTERM listener. Returns `addCloser(fn)`, which registers a function run once on the first stop
 * signal, and `stopping()`, the signal that started the shutdown or null.
 *
 * @param {{ proc?: NodeJS.Process, graceMs?: number, log?: Pick<Console, 'log' | 'warn' | 'error'> }} [options]
 */
export function installGracefulShutdown({
  proc = process,
  graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
  log = console,
} = {}) {
  /** @type {Set<(signal: string) => unknown>} */
  const closers = new Set();
  /** @type {string | null} */
  let stopSignal = null;
  const exit = proc.exit.bind(proc);

  proc.exit = (code) => exit(shutdownExitCode(code ?? proc.exitCode, stopSignal));

  const onSignal = (signal) => {
    if (stopSignal) return;
    stopSignal = signal;
    log.log?.(`magnus-ui: ${signal} received, shutting down`);
    const grace = setTimeout(() => {
      log.warn?.(`magnus-ui: shutdown did not finish within ${graceMs} ms; exiting`);
      exit(0);
    }, graceMs);
    grace.unref?.();
    const pending = [...closers].map(async (close) => {
      try { await close(signal); } catch (error) {
        log.error?.(`magnus-ui: shutdown step failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    void Promise.all(pending).then(() => {
      // Nobody else handles the signal (the framework has not started yet): end the process here.
      if (proc.listenerCount(signal) <= 1) exit(0);
    });
  };

  for (const signal of Object.keys(SIGNAL_EXIT_CODES)) proc.on(signal, onSignal);

  return {
    addCloser(close) {
      closers.add(close);
      return () => closers.delete(close);
    },
    stopping: () => stopSignal,
  };
}
