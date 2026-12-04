import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDirectoriesWithoutLinks, openDirectoryWithoutLinks, openWithoutLinks, PathChangedError, readRootOwnedFile } from './safe-open.js';

describe('opening a path without following links', () => {
  let base: string;
  let elsewhere: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'magnus-safe-open-')));
    elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'magnus-safe-open-target-')));
    await mkdir(join(base, 'profile'));
    await writeFile(join(base, 'profile', 'config'), 'own\n');
    await writeFile(join(elsewhere, 'config'), 'secret\n');
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); await rm(elsewhere, { recursive: true, force: true }); });

  it('opens a file through real directories', async () => {
    const handle = await openWithoutLinks(join(base, 'profile', 'config'));
    try { expect((await handle.readFile()).toString()).toBe('own\n'); } finally { await handle.close(); }
  });

  it('refuses a directory component that was swapped for a link', async () => {
    await rename(join(base, 'profile'), join(base, 'profile.real'));
    await symlink(elsewhere, join(base, 'profile'));
    // An ordinary open follows the link: this is what the walk prevents.
    expect(await readFile(join(base, 'profile', 'config'), 'utf8')).toBe('secret\n');
    await expect(openWithoutLinks(join(base, 'profile', 'config'))).rejects.toBeInstanceOf(PathChangedError);
    await expect(openDirectoryWithoutLinks(join(base, 'profile'))).rejects.toBeInstanceOf(PathChangedError);
  });

  it('refuses a link as the last component, for reading and for creating', async () => {
    await symlink(join(elsewhere, 'config'), join(base, 'profile', 'link'));
    await expect(openWithoutLinks(join(base, 'profile', 'link'))).rejects.toBeInstanceOf(PathChangedError);
    await symlink(join(elsewhere, 'created'), join(base, 'profile', 'dangling'));
    await expect(openWithoutLinks(join(base, 'profile', 'dangling'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)).rejects.toThrow();
    await expect(lstat(join(elsewhere, 'created'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates missing directories inside the directory it holds, never through a link', async () => {
    await makeDirectoriesWithoutLinks(join(base, 'profile', 'a', 'b'));
    expect((await lstat(join(base, 'profile', 'a', 'b'))).isDirectory()).toBe(true);
    await symlink(elsewhere, join(base, 'profile', 'out'));
    await expect(makeDirectoriesWithoutLinks(join(base, 'profile', 'out', 'made'))).rejects.toBeInstanceOf(PathChangedError);
    await expect(lstat(join(elsewhere, 'made'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires an absolute, normalized path', async () => {
    await expect(openWithoutLinks('relative/path')).rejects.toThrow(/absolute and normalized/);
    await expect(openWithoutLinks(`${base}/profile/../profile/config`)).rejects.toThrow(/absolute and normalized/);
  });

  it('reads a private file of root only when root owns it', async () => {
    // The test account's own file is not root's: the fallback for files a root agent left behind never serves it.
    if (process.getuid?.() !== 0) await expect(readRootOwnedFile(join(base, 'profile', 'config'), 1024)).rejects.toThrow(/not a private file of root/);
  });
});
