/**
 * Nothing the Control API signed before this agent last stopped is accepted after it starts
 * again. The replay cache lives in memory, and a signed request stays fresh for a minute, so
 * without this a request captured before a restart could be delivered once more after it.
 *
 * The floor is kept in `$AGENT_INSTALL_DIR/.magnus/node-auth-floor.json` and written twice per
 * run. A clean stop records the newest request timestamp this run accepted (the Control API's
 * clock): after the restart, only later ones pass. At start the file is marked as in use; when
 * the previous run did not stop cleanly, the floor is the moment this run started instead,
 * translated to the Control API's clock with the offset the agent learns from it.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const FILE = 'node-auth-floor.json';
interface StoredFloor { version: 1; clean: boolean; floor: number }
interface FloorState {
  file: string;
  /** Requests with a timestamp at or below this are refused. */
  floor: number;
  /** The floor is this agent's own clock (an unclean stop): add the offset to the Control API's clock when comparing. */
  local: boolean;
  /** The newest timestamp accepted in this run, or what the previous run left. */
  highest: number;
  /** The clock offset last seen, to record a local floor in the Control API's clock. */
  offset: number;
}
let state: FloorState | null = null;
let problem = '';

function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env['AGENT_INSTALL_DIR'] ?? process.cwd(), '.magnus');
}

function write(file: string, value: StoredFloor): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Load the floor the previous run left and mark the file as in use. Call once, before the
 * listener accepts requests. Returns a message when the floor could not be kept (the agent
 * then runs without one, as before); never throws.
 */
export function startRequestFloor(options: { directory?: string; now?: number } = {}): string | null {
  const directory = options.directory ?? stateDirectory();
  const file = join(directory, FILE);
  const now = options.now ?? Date.now();
  let stored: StoredFloor | null = null;
  let first = false;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredFloor>;
    if (value.version === 1 && typeof value.clean === 'boolean' && typeof value.floor === 'number' && Number.isSafeInteger(value.floor) && value.floor >= 0)
      stored = { version: 1, clean: value.clean, floor: value.floor };
  } catch (error) {
    // No file: the first start with this record, and nothing earlier to refuse.
    first = (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  state = stored?.clean ? { file, floor: stored.floor, local: false, highest: stored.floor, offset: 0 }
    : first ? { file, floor: 0, local: false, highest: 0, offset: 0 }
      : { file, floor: now, local: true, highest: stored?.floor ?? 0, offset: 0 };
  problem = '';
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    write(file, { version: 1, clean: false, floor: state.highest });
    return null;
  } catch (error) {
    problem = `The request floor could not be recorded in ${file} (${error instanceof Error ? error.message : String(error)}); requests signed before a restart are not refused`;
    return problem;
  }
}

/**
 * Whether a verified request with this timestamp (the Control API's clock, in milliseconds) may
 * be accepted, and note it as accepted. `clockOffsetMs` is the Control API's clock minus this
 * agent's. Without a started floor (tests, command-line tools) everything passes.
 */
export function signedRequestAdmitted(timestamp: number, clockOffsetMs = 0): boolean {
  if (!state) return true;
  state.offset = clockOffsetMs;
  if (timestamp <= state.floor + (state.local ? clockOffsetMs : 0)) return false;
  if (timestamp > state.highest) state.highest = timestamp;
  return true;
}

/** Record the floor for the next run. Synchronous: it also runs from the process `exit` event. */
export function closeRequestFloor(): void {
  if (!state || problem) return;
  // After an unclean stop nothing may pass the next start that this run would have refused.
  const floor = Math.max(state.highest, state.local ? Math.trunc(state.floor + state.offset) : state.floor);
  try { write(state.file, { version: 1, clean: true, floor }); } catch { /* the next start treats the run as unclean */ }
  state = null;
}

/** For tests. */
export function resetRequestFloor(): void {
  state = null;
  problem = '';
}
