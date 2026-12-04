/**
 * A root agent runs the code in its install directory and reads its secrets and state from
 * there. Whoever owns, or may write, any file or directory in it decides what root runs. So for
 * a privileged agent everything under the install directory must be root's and writable by root
 * alone (group write is accepted for the root group), and every directory above it must be
 * root's and not writable by every account unless sticky.
 *
 * Installers used to leave the directory to the account that ran them, and a self-upgrade then
 * handed each new version to that account too. A privileged agent that starts in such a tree
 * takes ownership of it once (`prepareInstallDirectory`): every entry becomes root's, without
 * following a link and without leaving the tree, and group and other write is removed. It never
 * changes a directory above its own; when one of those is another account's, or the tree cannot
 * be changed, it refuses to start and names the command that fixes it. `magnus-agent check`
 * reports the same, and what a start would do.
 */
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, futimesSync, lchownSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, writeFileSync, writeSync, type Stats,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

type EntryInfo = Pick<Stats, 'uid' | 'gid' | 'mode' | 'isSymbolicLink' | 'isDirectory'>;
export interface InstallTrustDeps {
  /** The agent's effective uid. */
  uid: number;
  lstat(path: string): EntryInfo;
  realpath(path: string): string;
  /** The names in a directory. */
  readdir(path: string): string[];
}

export interface InstallProblem { path: string; problem: string }
export interface InstallDirectoryReport {
  /** The install directory, links resolved. */
  root: string;
  /** Directories above the install directory, and what a link in it points to outside it. The agent never changes these. */
  outside: InstallProblem[];
  /** The first entries under the install directory that are another account's or writable by group or others. */
  tree: InstallProblem[];
  /** How many entries under the install directory have such a problem. */
  treeProblems: number;
  /** Entries examined. */
  entries: number;
  /** The walk stopped at its limit: the rest was not examined. */
  truncated: boolean;
}

/**
 * Entries a walk examines before it stops. An installed version holds about three thousand; the
 * command ledger under `.magnus` keeps a few files for every command a node ever ran, and at
 * four to five microseconds an entry this limit is a few seconds.
 */
export const INSTALL_WALK_LIMIT = 1_000_000;
const LISTED_PROBLEMS = 5;

const realDeps = (): InstallTrustDeps => ({ uid: process.geteuid?.() ?? -1, lstat: lstatSync, realpath: realpathSync, readdir: path => readdirSync(path) });

function ancestry(path: string): string[] {
  const chain: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    chain.unshift(current);
    if (dirname(current) === current) return chain;
  }
}

const inside = (root: string, path: string): boolean => path === root || path.startsWith(`${root}/`);

/** Why an entry is not root's alone, or null. A link has no mode of its own. */
function fault(info: EntryInfo): string | null {
  if (info.uid !== 0) return `belongs to uid ${info.uid}`;
  if (info.isSymbolicLink()) return null;
  if ((info.mode & 0o002) !== 0) return 'is writable by every account';
  if ((info.mode & 0o020) !== 0 && info.gid !== 0) return `is writable by group ${info.gid}`;
  return null;
}

/**
 * Examine the install directory as a root agent must find it: every directory above it, every
 * entry below it, and whatever a link in it names outside it. Read-only. An agent that is not
 * root is not held to any of this and gets an empty report.
 */
export function inspectInstallDirectory(dir: string, overrides: Partial<InstallTrustDeps> = {}): InstallDirectoryReport {
  const deps = { ...realDeps(), ...overrides };
  const written = resolve(dir);
  let root = written;
  try { root = deps.realpath(written); } catch { /* it does not exist yet, or is examined as written */ }
  const report: InstallDirectoryReport = { root, outside: [], tree: [], treeProblems: 0, entries: 0, truncated: false };
  if (deps.uid !== 0) return report;
  const seenOutside = new Set<string>();
  const above = (path: string): void => {
    if (seenOutside.has(path)) return;
    seenOutside.add(path);
    let info: EntryInfo;
    try { info = deps.lstat(path); } catch { return; }
    if (info.uid !== 0) report.outside.push({ path, problem: `belongs to uid ${info.uid}, which can replace everything below it` });
    else if (!info.isSymbolicLink() && (info.mode & 0o002) !== 0 && !(info.isDirectory() && (info.mode & 0o1000) !== 0))
      report.outside.push({ path, problem: 'is writable by every account' });
  };
  const note = (path: string, problem: string, inTree: boolean): void => {
    if (!inTree) { report.outside.push({ path, problem }); return; }
    report.treeProblems += 1;
    if (report.tree.length < LISTED_PROBLEMS) report.tree.push({ path, problem });
  };
  const walk = (path: string, inTree: boolean): void => {
    if (report.truncated) return;
    if (report.entries >= INSTALL_WALK_LIMIT) { report.truncated = true; return; }
    let info: EntryInfo;
    try { info = deps.lstat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') note(path, `cannot be examined (${(error as NodeJS.ErrnoException).code ?? 'error'})`, inTree);
      return;
    }
    report.entries += 1;
    const problem = fault(info);
    if (problem) note(path, problem, inTree);
    if (info.isSymbolicLink()) {
      // What a link names is used through it: inside the tree the walk reaches it anyway; outside it, it must be root's too.
      let target: string;
      try { target = deps.realpath(path); } catch { return; }
      if (inside(root, target) || seenOutside.has(target)) return;
      for (const component of ancestry(target).slice(0, -1)) if (!inside(root, component)) above(component);
      seenOutside.add(target);
      walk(target, false);
      return;
    }
    if (!info.isDirectory()) return;
    let names: string[];
    try { names = deps.readdir(path); }
    catch (error) { note(path, `cannot be listed (${(error as NodeJS.ErrnoException).code ?? 'error'})`, inTree); return; }
    for (const name of names) walk(join(path, name), inTree);
  };
  for (const chain of new Set([written, root])) for (const component of ancestry(chain).slice(0, -1)) above(component);
  walk(root, true);
  return report;
}

const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

/** The lines of a report, each problem with what fixes it. Empty when there is nothing to say. */
export function installProblemLines(report: InstallDirectoryReport): string[] {
  const lines: string[] = [];
  const why = `a privileged agent runs as root from ${report.root} and must not run code or read secrets another account controls`;
  for (const { path, problem } of report.outside) lines.push(`${path} ${problem}: ${why}`);
  if (report.outside.length) {
    const paths = [...new Set(report.outside.map(entry => entry.path))].map(quoted).join(' ');
    lines.push(`Fix (the agent never changes anything outside its install directory): sudo chown -h root:root ${paths} && sudo chmod go-w ${paths}, `
      + 'or move the install directory below a directory root owns, such as /opt');
  }
  if (report.treeProblems > 0) {
    const examples = report.tree.map(entry => `${entry.path} ${entry.problem}`).join('; ');
    lines.push(`${report.treeProblems} ${report.treeProblems === 1 ? 'entry' : 'entries'} under ${report.root} ${report.treeProblems === 1 ? 'is' : 'are'} not root's alone `
      + `(${examples}${report.treeProblems > report.tree.length ? '; …' : ''}): ${why}`);
  }
  if (report.treeProblems > 0) {
    lines.push(`Fix: sudo chown -R -h root:root ${quoted(report.root)} && sudo chmod -R go-w ${quoted(report.root)}, `
      + 'or run the agent unprivileged (magnus-agent install-service --unprivileged)');
  }
  return lines;
}

/** Said, but never a reason to refuse: the walk stopped at its limit with nothing wrong in what it examined. */
export function installNotes(report: InstallDirectoryReport): string[] {
  return report.truncated ? [`${report.root} holds more than ${INSTALL_WALK_LIMIT} entries; only the first ${INSTALL_WALK_LIMIT} were examined`] : [];
}

/**
 * What is wrong with `dir` for an agent running as root, with the commands that fix it. Empty
 * when the agent is not root, when nothing is wrong, and for a directory that does not exist yet.
 */
export function installDirectoryProblems(dir: string, overrides: Partial<InstallTrustDeps> = {}): string[] {
  return installProblemLines(inspectInstallDirectory(dir, overrides));
}

/**
 * Whether `dir` is an agent's install directory: it holds the agent's own `.env` or launcher,
 * and the installed package as a real directory below `current` (the versioned layout) or
 * below `node_modules`. A source checkout, where the package is a workspace link, is not one,
 * nor is a directory that merely has the package among its modules; the agent never takes
 * ownership of those.
 */
export function holdsInstalledAgent(dir: string): boolean {
  const own = ['.env', join('launcher', 'launcher.mjs')].some(name => { try { return lstatSync(join(dir, name)).isFile(); } catch { return false; } });
  if (!own) return false;
  for (const base of ['current', '.']) {
    try {
      const modules = realpathSync(join(dir, base, 'node_modules'));
      if (!inside(realpathSync(dir), modules)) continue;
      const info = lstatSync(join(modules, '@hivemagnus', 'magnus-agent'));
      if (info.isDirectory() && !info.isSymbolicLink()) return true;
    } catch { /* not this layout */ }
  }
  return false;
}

export interface InstallTakeover {
  /** Entries whose owner or mode was changed. */
  changed: number;
  /** Files replaced by a fresh copy of their own (see `takeInstallOwnership`). */
  copied: number;
  /** Accounts other than root that owned entries. */
  previousOwners: number[];
  /** Left as they were: a mount point inside the tree is not entered. */
  skipped: Array<{ path: string; reason: string }>;
  /** Could not be changed. */
  failed: Array<{ path: string; code: string }>;
  entries: number;
}

const DESCRIPTORS = '/proc/self/fd';

/**
 * Make everything under `dir` root's and writable by root alone.
 *
 * The walk never goes by a path another account can redirect. Each directory is opened without
 * following a link, given to root and closed to others through that descriptor, and only then
 * listed: from that moment nobody else can add, rename or replace an entry in it. Its entries
 * are reached through the descriptor (`/proc/self/fd/<fd>/<name>`). A link is given to root
 * itself and never followed. A file is replaced by a fresh copy with the same content, mode
 * and times: a handle the other account opened earlier, or another hard link to the file,
 * then still names the old file and can no longer change what root runs, and a file that has
 * another name outside the tree keeps its owner and mode there. Where no copy can be made (a
 * full disk) the file itself is given to root. A mount point is not entered. The caller has
 * checked that every directory above `dir` is root's.
 *
 * `owner` is for tests that cannot run as root.
 */
export function takeInstallOwnership(dir: string, owner: { uid: number; gid: number } = { uid: 0, gid: 0 }): InstallTakeover {
  const result: InstallTakeover = { changed: 0, copied: 0, previousOwners: [], skipped: [], failed: [], entries: 0 };
  const previous = new Set<number>();
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const compliant = (info: Stats): boolean => info.uid === owner.uid && (info.mode & 0o002) === 0 && ((info.mode & 0o020) === 0 || info.gid === owner.gid);
  const fail = (path: string, error: unknown): void => { result.failed.push({ path, code: (error as NodeJS.ErrnoException).code ?? 'error' }); };
  /** Owner first (the kernel then drops set-id bits and the old owner can no longer change the mode), then the mode. */
  const take = (descriptor: number, info: Stats): void => {
    if (info.uid !== owner.uid) { previous.add(info.uid); fchownSync(descriptor, owner.uid, owner.gid); }
    const now = fstatSync(descriptor);
    const wanted = now.mode & (info.uid !== owner.uid ? 0o755 : 0o7755);
    if ((now.mode & 0o7777) !== wanted) fchmodSync(descriptor, wanted);
    result.changed += 1;
  };
  const copyOf = (directory: number, name: string, display: string): void => {
    const through = `${DESCRIPTORS}/${directory}/${name}`;
    const source = openSync(through, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const temporary = `${DESCRIPTORS}/${directory}/.${name.slice(0, 100)}.${randomBytes(6).toString('hex')}.own`;
    try {
      const info = fstatSync(source);
      if (!info.isFile()) throw Object.assign(new Error(`${display} is not a regular file`), { code: 'EINVAL' });
      const target = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        for (;;) {
          const count = readSync(source, buffer, 0, buffer.length, null);
          if (count <= 0) break;
          let written = 0;
          while (written < count) written += writeSync(target, buffer, written, count - written);
        }
        if (owner.uid !== (process.geteuid?.() ?? owner.uid) || owner.gid !== (process.getegid?.() ?? owner.gid)) fchownSync(target, owner.uid, owner.gid);
        fchmodSync(target, info.mode & 0o755);
        futimesSync(target, info.atime, info.mtime);
        // No fsync per file: thousands of them would hold up the start for minutes on slow storage, and the
        // rename below replaces a file, which the file systems agents run on order after the data anyway.
      } finally { closeSync(target); }
      renameSync(temporary, through);
      if (info.uid !== owner.uid) previous.add(info.uid);
      result.copied += 1;
      result.changed += 1;
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    } finally { closeSync(source); }
  };
  const directoryAt = (descriptor: number, display: string, device: number): void => {
    const info = fstatSync(descriptor);
    if (!compliant(info)) take(descriptor, info);
    // Frozen from here: only root can change what this directory holds.
    for (const name of readdirSync(`${DESCRIPTORS}/${descriptor}`)) {
      const through = `${DESCRIPTORS}/${descriptor}/${name}`;
      const path = join(display, name);
      result.entries += 1;
      try {
        const child = lstatSync(through);
        if (child.isSymbolicLink()) {
          if (child.uid !== owner.uid) { previous.add(child.uid); lchownSync(through, owner.uid, owner.gid); result.changed += 1; }
        } else if (child.isDirectory()) {
          if (child.dev !== device) { result.skipped.push({ path, reason: 'a mount point: not entered' }); continue; }
          const inner = openSync(through, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { directoryAt(inner, path, device); } finally { closeSync(inner); }
        } else if (child.isFile()) {
          if (compliant(child)) continue;
          try { copyOf(descriptor, name, path); continue; }
          catch (error) { if (child.nlink > 1) throw error; /* no room for a copy: take the file itself */ }
          const file = openSync(through, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const opened = fstatSync(file);
            if (!opened.isFile()) throw Object.assign(new Error(`${path} changed`), { code: 'EINVAL' });
            take(file, opened);
          } finally { closeSync(file); }
        } else if (child.uid !== owner.uid) {
          // A socket, FIFO or device is never opened; what is left of it shows in the check that follows.
          previous.add(child.uid);
          lchownSync(through, owner.uid, owner.gid);
          result.changed += 1;
        }
      } catch (error) { fail(path, error); }
    }
  };
  const root = realpathSync(resolve(dir));
  const descriptor = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { directoryAt(descriptor, root, fstatSync(descriptor).dev); }
  catch (error) { fail(root, error); }
  finally { closeSync(descriptor); }
  result.previousOwners = [...previous].sort((a, b) => a - b);
  return result;
}

export interface InstallOwnershipRecord {
  version: 1;
  /** When the agent last took ownership of its install directory. */
  takenAt: string;
  agentVersion: string;
  /** Accounts other than root that owned entries before. */
  previousOwners: number[];
  changed: number;
  copied: number;
  skipped: number;
}
const RECORD = join('.magnus', 'install-ownership.json');

/** The record of the last takeover, or null when the agent never took ownership here. */
export function installOwnershipRecord(dir: string): InstallOwnershipRecord | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, RECORD), 'utf8')) as Partial<InstallOwnershipRecord>;
    if (value.version !== 1 || typeof value.takenAt !== 'string' || !Array.isArray(value.previousOwners)) return null;
    return { version: 1, takenAt: value.takenAt, agentVersion: String(value.agentVersion ?? ''), previousOwners: value.previousOwners.filter(uid => Number.isSafeInteger(uid)),
      changed: Number(value.changed) || 0, copied: Number(value.copied) || 0, skipped: Number(value.skipped) || 0 };
  } catch { return null; }
}

function writeRecord(dir: string, record: InstallOwnershipRecord): void {
  mkdirSync(join(dir, '.magnus'), { recursive: true, mode: 0o700 });
  const file = join(dir, RECORD);
  const temporary = `${file}.${process.pid}.tmp`;
  try { writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 }); renameSync(temporary, file); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/** `take` (the default): a privileged agent takes ownership of an install tree another account holds. `refuse`: it refuses to start instead. */
export function installOwnershipMode(env: NodeJS.ProcessEnv = process.env): 'take' | 'refuse' {
  return (env['MAGNUS_AGENT_INSTALL_OWNERSHIP'] ?? '').trim().toLowerCase() === 'refuse' ? 'refuse' : 'take';
}

export type InstallOwnershipPlan =
  /** The agent is not root: nothing here applies to it. */
  | { action: 'none'; applies: false; report: InstallDirectoryReport }
  | { action: 'none'; applies: true; report: InstallDirectoryReport }
  /** The tree is another account's and a start takes ownership of it. */
  | { action: 'take'; applies: true; report: InstallDirectoryReport }
  /** The agent will not start: `reason` says why it does not take ownership itself. */
  | { action: 'refuse'; applies: true; report: InstallDirectoryReport; reason: string };

export interface InstallOwnershipDeps {
  uid: number;
  mode: 'take' | 'refuse';
  inspect(dir: string): InstallDirectoryReport;
  recognise(dir: string): boolean;
  take(dir: string): InstallTakeover;
  record(dir: string, record: InstallOwnershipRecord): void;
  agentVersion: string;
  now(): Date;
}
const ownershipDeps = (): InstallOwnershipDeps => ({
  uid: process.geteuid?.() ?? -1, mode: installOwnershipMode(), inspect: dir => inspectInstallDirectory(dir), recognise: holdsInstalledAgent,
  take: dir => takeInstallOwnership(dir), record: writeRecord, agentVersion: '', now: () => new Date(),
});

/** What a start would do about the install directory, without changing anything. */
export function planInstallDirectory(dir: string, overrides: Partial<InstallOwnershipDeps> = {}): InstallOwnershipPlan {
  const deps = { ...ownershipDeps(), ...overrides };
  if (deps.uid !== 0) return { action: 'none', applies: false, report: { root: resolve(dir), outside: [], tree: [], treeProblems: 0, entries: 0, truncated: false } };
  const report = deps.inspect(dir);
  if (report.outside.length === 0 && report.treeProblems === 0) return { action: 'none', applies: true, report };
  const refuse = (reason: string): InstallOwnershipPlan => ({ action: 'refuse', applies: true, report, reason });
  if (report.outside.length) return refuse('a directory above the install directory, or something a link in it names outside it, is not root\'s; the agent changes nothing outside its install directory');
  if (deps.mode === 'refuse') return refuse('MAGNUS_AGENT_INSTALL_OWNERSHIP=refuse');
  if (!deps.recognise(report.root)) return refuse('it does not hold an installed agent (a source checkout is never taken over)');
  return { action: 'take', applies: true, report };
}

export type InstallOwnershipOutcome =
  | { state: 'not-applicable' }
  | { state: 'ok'; notes: string[] }
  | { state: 'taken'; record: InstallOwnershipRecord; takeover: InstallTakeover; before: InstallDirectoryReport; notes: string[] }
  | { state: 'refused'; reason: string; lines: string[] };

/**
 * Called once when a privileged agent starts, before it loads anything else from the install
 * directory. A tree another account holds is taken for root; when that cannot be done, the
 * outcome says why and the configuration check then stops the start with the same lines.
 */
export function prepareInstallDirectory(dir: string, overrides: Partial<InstallOwnershipDeps> = {}): InstallOwnershipOutcome {
  const deps = { ...ownershipDeps(), ...overrides };
  const plan = planInstallDirectory(dir, deps);
  if (!plan.applies) return { state: 'not-applicable' };
  if (plan.action === 'none') return { state: 'ok', notes: installNotes(plan.report) };
  if (plan.action === 'refuse') return { state: 'refused', reason: plan.reason, lines: installProblemLines(plan.report) };
  const total: InstallTakeover = { changed: 0, copied: 0, previousOwners: [], skipped: [], failed: [], entries: 0 };
  let after = plan.report;
  // A second pass covers what another root process (the launcher, a timer) wrote for the old owner in between.
  for (let pass = 0; pass < 2 && (after.treeProblems > 0); pass++) {
    let takeover: InstallTakeover;
    try { takeover = deps.take(plan.report.root); }
    catch (error) { return { state: 'refused', reason: `the install directory could not be changed (${error instanceof Error ? error.message : String(error)})`, lines: installProblemLines(after) }; }
    total.changed += takeover.changed; total.copied += takeover.copied; total.entries = takeover.entries;
    total.previousOwners = [...new Set([...total.previousOwners, ...takeover.previousOwners])].sort((a, b) => a - b);
    total.skipped = takeover.skipped; total.failed = takeover.failed;
    after = deps.inspect(dir);
  }
  if (after.outside.length || after.treeProblems > 0) {
    const failed = total.failed.slice(0, 3).map(entry => `${entry.path} (${entry.code})`).join(', ');
    const skipped = total.skipped.slice(0, 3).map(entry => `${entry.path} (${entry.reason})`).join(', ');
    return { state: 'refused', lines: installProblemLines(after),
      reason: `the agent could not make all of it root's${failed ? `: ${failed}` : ''}${skipped ? `; not entered: ${skipped}` : ''}` };
  }
  const record: InstallOwnershipRecord = { version: 1, takenAt: deps.now().toISOString(), agentVersion: deps.agentVersion,
    previousOwners: total.previousOwners, changed: total.changed, copied: total.copied, skipped: total.skipped.length };
  try { deps.record(plan.report.root, record); } catch { /* the log line and the heartbeat of this run still say it */ }
  lastTakeover = record;
  return { state: 'taken', record, takeover: total, before: plan.report, notes: installNotes(after) };
}

let lastTakeover: InstallOwnershipRecord | null | undefined;
/** For the heartbeat: the last takeover of this install directory, from this run or an earlier one. */
export function reportedInstallOwnership(dir: string): InstallOwnershipRecord | null {
  if (lastTakeover === undefined) lastTakeover = installOwnershipRecord(dir);
  return lastTakeover;
}

/** For tests. */
export function resetInstallOwnershipState(): void {
  lastTakeover = undefined;
}
