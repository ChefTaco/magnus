import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ownerCommand, parseToolSurface, pluginEnabled, safeInstallPath, verifyArtifact } from './hermes-sync.js';
import type { OwnerExecutionDeps } from './utils/owner-exec.js';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

describe('Hermes sync immutable skill and tool inventory', () => {
  it('accepts category paths and rejects parent traversal, absolute paths, and empty segments', () => {
    expect(safeInstallPath('writing/book-blueprint')).toBe(true);
    for (const path of ['../escape', '/absolute', 'writing//book', 'writing/./book', ''])
      expect(safeInstallPath(path)).toBe(false);
  });

  it('checks the whole artifact and each file before a skill can be installed', () => {
    const bytes = Buffer.from('---\nname: book\ndescription: Blueprint\n---\n');
    const artifact = { format: 'magnus-hermes-skill-v1', installPath: 'writing/book',
      files: [{ path: 'SKILL.md', contentBase64: bytes.toString('base64'), sha256: sha(bytes), mode: 420 }] };
    expect(verifyArtifact(artifact, sha(JSON.stringify(artifact))).installPath).toBe('writing/book');
    expect(() => verifyArtifact(artifact, '0'.repeat(64))).toThrow('hash mismatch');
    const forged = { ...artifact, files: [{ ...artifact.files[0], sha256: '0'.repeat(64) }] };
    expect(() => verifyArtifact(forged, sha(JSON.stringify(forged)))).toThrow('file hash mismatch');
  });

  it('extracts the actual enabled platform tools from native Hermes summary output', () => {
    const summary = '\x1b[1m☤ Tool Summary\x1b[0m\n  🖥️  CLI  (2/3)\n    ✓ 💻 Terminal & Processes\n    ✓ 📚 Skills\n  📱 Telegram  (1/3)\n    ✓ 📚 Skills\n';
    const clean = summary.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    expect(parseToolSurface(clean)).toEqual([
      { platform: 'cli', enabled: ['💻 Terminal & Processes', '📚 Skills'] },
      { platform: 'telegram', enabled: ['📚 Skills'] },
    ]);
    expect(() => parseToolSurface('Tool Summary\n')).toThrow();
  });

  it('recognizes enabled plugin status without treating Hermes not enabled as enabled', () => {
    expect(pluginEnabled('enabled')).toBe(true);
    expect(pluginEnabled('not enabled')).toBe(false);
    expect(pluginEnabled('disabled')).toBe(false);
  });
});

describe('Hermes sync runs profile programs as the account that controls the profile', () => {
  type Entry = { uid: number; mode?: number; link?: string; directory?: boolean };
  const root = (entries: Record<string, Entry>): Partial<OwnerExecutionDeps> => {
    const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
    return {
      euid: 0,
      pathEnv: '/usr/bin',
      lstat: async path => {
        const entry = entries[path];
        if (!entry) throw missing();
        return { uid: entry.uid, mode: entry.mode ?? 0o755, isSymbolicLink: () => entry.link !== undefined, isDirectory: () => entry.directory ?? false };
      },
      realpath: async path => { const entry = entries[path]; if (!entry) throw missing(); return entry.link ?? path; },
      account: async uid => (uid === 1000 ? { name: 'operator', uid: 1000, gid: 1000, home: '/home/operator' } : null),
    };
  };
  const host: Record<string, Entry> = {
    '/': { uid: 0, directory: true }, '/usr': { uid: 0, directory: true }, '/usr/bin': { uid: 0, directory: true },
    '/usr/bin/script': { uid: 0 }, '/root': { uid: 0, mode: 0o700, directory: true },
    '/home': { uid: 0, directory: true }, '/home/operator': { uid: 1000, directory: true },
    '/home/operator/.local': { uid: 1000, directory: true }, '/home/operator/.local/bin': { uid: 1000, directory: true },
    '/home/operator/.local/bin/hermes': { uid: 1000 },
    '/home/operator/.hermes': { uid: 1000, directory: true }, '/home/operator/.hermes/profiles': { uid: 1000, directory: true },
  };
  const profile = '/home/operator/.hermes/profiles/work';

  it('never runs the account\'s own binary as root when the profile home is a link to a root-owned directory', async () => {
    for (const link of ['/', '/root']) {
      const planted = { ...host, [profile]: { uid: 1000, link } };
      const run = await ownerCommand('hermes', profile, root(planted));
      expect(run).toMatchObject({ command: '/home/operator/.local/bin/hermes', uid: 1000, gid: 1000, cwd: '/home/operator' });
      expect(run.env).toMatchObject({ HOME: '/home/operator', USER: 'operator', HERMES_HOME: profile, XDG_RUNTIME_DIR: '/run/user/1000' });
      // A system program pointed at that home runs as the account too: the home's configuration is the account's code.
      await expect(ownerCommand('/usr/bin/script', profile, root(planted))).resolves.toMatchObject({ command: '/usr/bin/script', uid: 1000, gid: 1000 });
    }
  });

  it('runs against an ordinary profile as its account, and refuses a binary outside the accepted locations', async () => {
    const ordinary = { ...host, [profile]: { uid: 1000, directory: true } };
    await expect(ownerCommand('hermes', profile, root(ordinary))).resolves.toMatchObject({ uid: 1000, gid: 1000 });
    await expect(ownerCommand('/tmp/hermes', profile, root(ordinary))).rejects.toThrow('Unsafe Hermes binary path');
    await expect(ownerCommand('/home/operator/.local/bin/missing', profile, root(ordinary))).rejects.toThrow('does not exist');
  });
});
