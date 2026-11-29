import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { argon2Roots, HASH_PASSWORD_SCRIPT } from './init.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A stand-in argon2 (CommonJS, like the real one) that tags its output with where it was loaded from. */
function fakeArgon2(dir: string, tag: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'argon2', version: '0.0.0-test', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), `exports.argon2id = 2; exports.hash = async (password, options) => '${tag}:' + options.type + ':' + password.length;`);
}

function hash(versionDir: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', HASH_PASSWORD_SCRIPT, ...argon2Roots(versionDir)],
    { cwd: versionDir, env: { ...process.env, MAGNUS_INIT_PASSWORD: 'correct horse' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('init password hash', () => {
  it('finds argon2 nested under the console package of a shrinkwrapped release', () => {
    const version = mkdtempSync(join(tmpdir(), 'magnus-init-hash-')); dirs.push(version);
    mkdirSync(join(version, 'node_modules', '@hivemagnus', 'magnus-ui'), { recursive: true });
    fakeArgon2(join(version, 'node_modules', '@hivemagnus', 'magnus-ui', 'node_modules', 'argon2'), 'ui');
    fakeArgon2(join(version, 'node_modules', '@hivemagnus', 'magnus-server', 'node_modules', 'argon2'), 'server');
    expect(hash(version)).toBe('ui:2:13');
  });

  it('falls back to the server package, then to a hoisted argon2 (releases before 3.2.0)', () => {
    const server = mkdtempSync(join(tmpdir(), 'magnus-init-hash-')); dirs.push(server);
    mkdirSync(join(server, 'node_modules', '@hivemagnus', 'magnus-ui'), { recursive: true });
    fakeArgon2(join(server, 'node_modules', '@hivemagnus', 'magnus-server', 'node_modules', 'argon2'), 'server');
    expect(hash(server)).toBe('server:2:13');

    const hoisted = mkdtempSync(join(tmpdir(), 'magnus-init-hash-')); dirs.push(hoisted);
    mkdirSync(join(hoisted, 'node_modules', '@hivemagnus', 'magnus-server'), { recursive: true });
    fakeArgon2(join(hoisted, 'node_modules', 'argon2'), 'hoisted');
    expect(hash(hoisted)).toBe('hoisted:2:13');
  });

  it('fails with a message naming where it looked when no argon2 is installed', () => {
    const empty = mkdtempSync(join(tmpdir(), 'magnus-init-hash-')); dirs.push(empty);
    expect(() => hash(empty)).toThrow(/argon2 is not installed with this release/);
  });
});
