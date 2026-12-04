/**
 * Path walks that never follow a symbolic link. Node has no openat(2), so each component is
 * opened through the descriptor of its parent (`/proc/self/fd/<fd>/<name>`) with O_NOFOLLOW:
 * the lookup happens inside the directory that descriptor holds, whatever the path names by
 * then. An account that swaps a directory for a link while the agent works gets a refusal
 * instead of a redirected read or write.
 */
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, type FileHandle } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

const DESCRIPTORS = '/proc/self/fd';

/** A component was a symbolic link, or stopped being a directory, while the path was walked. */
export class PathChangedError extends Error {
  constructor(path: string) { super(`${path} changed while it was being opened`); this.name = 'PathChangedError'; }
}

let descriptorPaths: boolean | undefined;
async function descriptorPathsAvailable(): Promise<boolean> {
  descriptorPaths ??= await access(DESCRIPTORS).then(() => true, () => false);
  return descriptorPaths;
}

function partsOf(path: string): string[] {
  if (!path.startsWith(sep) || path.includes('\0') || resolve(path) !== path) throw new Error('The path must be absolute and normalized');
  return path.split(sep).filter(Boolean);
}

const changed = (error: unknown): boolean => ['ELOOP', 'ENOTDIR', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Open the directory `path`, every component a real directory. With `create`, missing
 * components are made (mode `create.mode`, subject to the umask) inside the directory already
 * held open. The caller closes the handle.
 */
export async function openDirectoryWithoutLinks(path: string, create?: { mode?: number }): Promise<FileHandle> {
  const parts = partsOf(path);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  if (!(await descriptorPathsAvailable())) {
    // No /proc (not Linux): check each component, then open the result without following its last one.
    let current: string = sep;
    for (const part of parts) {
      current = resolve(current, part);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' && create) return null; throw error; });
      if (!info) { await mkdir(current, create?.mode ?? 0o777).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; }); continue; }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new PathChangedError(current);
    }
    return open(path, flags).catch((error: unknown) => { throw changed(error) ? new PathChangedError(path) : error; });
  }
  let current = await open(sep, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    let walked: string = '';
    for (const part of parts) {
      walked = `${walked}${sep}${part}`;
      const through = `${DESCRIPTORS}/${current.fd}/${part}`;
      let next: FileHandle;
      try { next = await open(through, flags); }
      catch (error) {
        if (changed(error)) throw new PathChangedError(walked);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
        await mkdir(through, create.mode ?? 0o777).catch((failure: NodeJS.ErrnoException) => { if (failure.code !== 'EEXIST') throw failure; });
        next = await open(through, flags).catch((failure: unknown) => { throw changed(failure) ? new PathChangedError(walked) : failure; });
      }
      await current.close();
      current = next;
    }
    return current;
  } catch (error) {
    await current.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Open `path` with `flags` (O_NOFOLLOW is added) so that no component, the last included, is
 * followed as a symbolic link. Throws {@link PathChangedError} when one is a link.
 */
export async function openWithoutLinks(path: string, flags: number = constants.O_RDONLY, mode?: number): Promise<FileHandle> {
  const parts = partsOf(path);
  const name = parts.pop();
  if (name === undefined) return openDirectoryWithoutLinks(path);
  const directory = await openDirectoryWithoutLinks(parts.length ? `${sep}${parts.join(sep)}` : sep);
  try {
    const through = (await descriptorPathsAvailable()) ? `${DESCRIPTORS}/${directory.fd}/${name}` : path;
    return await open(through, flags | constants.O_NOFOLLOW, mode).catch((error: unknown) => { throw changed(error) ? new PathChangedError(path) : error; });
  } finally {
    await directory.close().catch(() => undefined);
  }
}

/** Create `path` and its missing parents as real directories, never through a symbolic link. */
export async function makeDirectoriesWithoutLinks(path: string, mode?: number): Promise<void> {
  const handle = await openDirectoryWithoutLinks(path, mode === undefined ? {} : { mode });
  await handle.close();
}

/**
 * Read a regular file that root owns and nothing else links to, without following a link in any
 * component. For files an earlier root agent left in an account's tree with mode 0600: the
 * account cannot read them, and root must not read whatever the path names by the time it opens it.
 */
export async function readRootOwnedFile(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await openWithoutLinks(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== 0 || info.nlink !== 1) throw new Error(`${path} is not a private file of root`);
    if (info.size > maxBytes) throw new Error(`${path} exceeds ${maxBytes} bytes`);
    const data = await handle.readFile();
    if (data.length > maxBytes) throw new Error(`${path} exceeds ${maxBytes} bytes`);
    return data;
  } finally {
    await handle.close();
  }
}
