/**
 * A root agent runs the code in its install directory and reads its secrets from there. When
 * another account owns that directory, or the launcher, the versions or the environment file in
 * it, that account decides what root runs. A privileged agent refuses to start in such a layout;
 * `magnus-agent check` reports the same problems.
 *
 * Group write is accepted only for the root group, and a directory above the install directory
 * is judged like any system path: owned by root, and not writable by every account unless sticky.
 */
import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface InstallTrustDeps {
  /** The agent's effective uid. */
  uid: number;
  lstat(path: string): Pick<Stats, 'uid' | 'gid' | 'mode' | 'isSymbolicLink' | 'isDirectory'>;
  realpath(path: string): string;
}

/** Entries of the install directory that decide what a root agent runs and which secrets it holds. */
export const TRUSTED_INSTALL_ENTRIES = ['.env', 'launcher', 'launcher/launcher.mjs', 'current', 'versions', 'last-good', 'node_modules'] as const;

const realDeps = (): InstallTrustDeps => ({ uid: process.geteuid?.() ?? -1, lstat: lstatSync, realpath: realpathSync });

function ancestry(path: string): string[] {
  const chain: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    chain.unshift(current);
    if (dirname(current) === current) return chain;
  }
}

/**
 * What is wrong with `dir` for an agent running as root, one line per path, with the command
 * that fixes it. Empty when the agent is not root, when nothing is wrong, and for entries that
 * do not exist (a layout without the launcher has no `current`).
 */
export function installDirectoryProblems(dir: string, overrides: Partial<InstallTrustDeps> = {}): string[] {
  const deps = { ...realDeps(), ...overrides };
  if (deps.uid !== 0) return [];
  const root = resolve(dir);
  const problems = new Map<string, string>();
  const judged = new Set<string>();
  const stat = (path: string): ReturnType<InstallTrustDeps['lstat']> | null => {
    try { return deps.lstat(path); } catch { return null; }
  };
  /** A directory above the install directory: root's, and not open to every account. */
  const judgeAbove = (path: string): void => {
    const info = stat(path);
    if (!info) return;
    if (info.uid !== 0) problems.set(path, `${path} belongs to uid ${info.uid}, which can replace everything below it`);
    else if (!info.isSymbolicLink() && (info.mode & 0o002) !== 0 && !(info.isDirectory() && (info.mode & 0o1000) !== 0))
      problems.set(path, `${path} is writable by every account`);
  };
  /** The install directory or one of its entries: root's, and writable by root alone. */
  const judge = (path: string): void => {
    if (judged.has(path)) return;
    judged.add(path);
    const info = stat(path);
    if (!info) return;
    if (info.uid !== 0) { problems.set(path, `${path} belongs to uid ${info.uid}`); return; }
    if (info.isSymbolicLink()) {
      // The link is root's; what it names must be too.
      let target: string;
      try { target = deps.realpath(path); } catch { return; }
      for (const component of ancestry(target).slice(0, -1)) if (!judged.has(component) && component !== root && !component.startsWith(`${root}/`)) judgeAbove(component);
      judge(target);
      return;
    }
    if ((info.mode & 0o002) !== 0) problems.set(path, `${path} is writable by every account`);
    else if ((info.mode & 0o020) !== 0 && info.gid !== 0) problems.set(path, `${path} is writable by group ${info.gid}`);
  };
  for (const component of ancestry(root).slice(0, -1)) judgeAbove(component);
  judge(root);
  for (const entry of TRUSTED_INSTALL_ENTRIES) judge(join(root, entry));
  if (problems.size === 0) return [];
  const paths = [...problems.keys()].map(path => `'${path.replaceAll("'", "'\\''")}'`).join(' ');
  return [
    ...[...problems.values()].map(problem => `${problem}: a privileged agent runs as root from ${root} and must not run code or read secrets another account controls`),
    `Fix: sudo chown -h root:root ${paths} && sudo chmod go-w ${paths} (links keep their mode), or run the agent unprivileged (magnus-agent install-service --unprivileged)`,
  ];
}
