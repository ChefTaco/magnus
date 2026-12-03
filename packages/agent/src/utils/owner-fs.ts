/**
 * File work inside a tree that another account owns.
 *
 * A root agent must not read, write, rename or remove by path inside a directory another
 * account controls: that account can swap any component for a link between the agent's check
 * and its use, and have root write the account's content to a file of root's (or read one).
 * `ownerFs` does the work as the account instead. It starts a short-lived child with the
 * account's uid and gid, no supplementary groups and a fixed minimal environment, hands it a
 * list of file operations as data, and reads the results back. The kernel then applies the
 * account's own permissions to every step, so a planted link reaches only what the account
 * could reach anyway, and what the child creates belongs to the account with no chown.
 *
 * The parent keeps the network calls and never puts its own configuration or credentials in a
 * request. An agent that is not root, and a tree root alone controls, run the same operations
 * in this process.
 */
import { spawn } from 'node:child_process';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { controllingAccount, type OwnerAccount, type OwnerExecutionDeps } from './owner-exec.js';
import { readRootOwnedFile } from './safe-open.js';

export type OwnerFsEntryType = 'file' | 'dir' | 'link' | 'other';

export type OwnerFsOp = (
  /** A regular file's bytes. A symbolic link is refused (ELOOP) unless `follow`. */
  | { op: 'read'; path: string; maxBytes?: number; follow?: boolean }
  /**
   * Replace `path` atomically (temporary file in the same directory, fsync, rename). The mode
   * defaults to the existing file's, or 0600 for a new one. `exclusive` creates the file and
   * fails when anything is there. `follow` writes the file a link at `path` points to.
   * `owner` is applied only when the work runs in the agent's own process as root.
   */
  | { op: 'write'; path: string; data: string; mode?: number; exclusive?: boolean; follow?: boolean; parents?: boolean; owner?: { uid: number; gid: number } }
  /** Make a directory. An existing directory is kept; a link or a file there is refused. */
  | { op: 'mkdir'; path: string; mode?: number; recursive?: boolean; exclusive?: boolean }
  | { op: 'rename'; from: string; to: string; noReplace?: boolean }
  | { op: 'remove'; path: string; recursive?: boolean }
  | { op: 'list'; path: string }
  /** Every entry below a directory, links not entered: relative path, type, size and mode. */
  | { op: 'walk'; path: string; maxDepth?: number; maxEntries?: number }
  | { op: 'stat'; path: string; follow?: boolean }
  | { op: 'readlink'; path: string }
  /** Point the link `path` at `target` atomically; anything but a link already there is refused. */
  | { op: 'symlink'; path: string; target: string }
  | { op: 'digest'; path: string }
  | { op: 'identity' }
) & {
  /** A failed optional operation does not stop the batch. */
  optional?: boolean;
};

export interface OwnerFsStat { type: OwnerFsEntryType; mode: number; size: number; uid: number; gid: number; mtimeMs: number; nlink: number }
export interface OwnerFsWalkEntry { path: string; type: OwnerFsEntryType; size: number; mode: number }
export type OwnerFsResult =
  | { ok: false; code: string; message: string }
  | ({ ok: true } & Record<string, unknown>);

export interface OwnerFsRequest { base: string; ops: OwnerFsOp[] }
export interface OwnerFsResponse { results?: OwnerFsResult[]; fatal?: string }

/* eslint-disable no-var */
/**
 * Runs the operations with synchronous `fs` calls. This one function is the whole worker: the
 * child evaluates its source (`Function.prototype.toString`), so it must use nothing but its
 * parameters and plain JavaScript an older Node.js also runs.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function performOwnerFsOps(fs: any, path: any, crypto: any, request: any): OwnerFsResponse {
  var C = fs.constants;
  var NOFOLLOW = C.O_NOFOLLOW || 0;
  var base = request.base;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function failure(code: string, message: string): any { var error: any = new Error(message); error.code = code; return error; }
  function inside(value: unknown): string {
    if (typeof value !== 'string' || value.charAt(0) !== '/' || value.indexOf('\0') !== -1 || path.resolve(value) !== value)
      throw failure('EINVAL', 'A path must be absolute and normalized');
    if (value !== base && value.slice(0, base.length + 1) !== base + '/') throw failure('EACCES', value + ' is outside ' + base);
    return value;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function typeOf(info: any): string { return info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other'; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function describe(info: any): any {
    return { type: typeOf(info), mode: info.mode & 4095, size: info.size, uid: info.uid, gid: info.gid, mtimeMs: info.mtimeMs, nlink: info.nlink };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function lstatOrNull(target: string): any {
    try { return fs.lstatSync(target); }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    catch (error: any) { if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null; throw error; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function openRegular(target: string, follow: boolean): any {
    var descriptor = fs.openSync(target, C.O_RDONLY | (C.O_NONBLOCK || 0) | (follow ? 0 : NOFOLLOW));
    try {
      var info = fs.fstatSync(descriptor);
      if (!info.isFile()) throw failure('EINVAL', target + ' is not a regular file');
      return { descriptor: descriptor, info: info };
    } catch (error) { fs.closeSync(descriptor); throw error; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function run(op: any): any {
    if (op.op === 'identity')
      return { uid: process.getuid ? process.getuid() : -1, gid: process.getgid ? process.getgid() : -1, groups: process.getgroups ? process.getgroups() : [] };
    if (op.op === 'read' || op.op === 'digest') {
      var source = inside(op.path);
      var opened = openRegular(source, op.follow === true);
      try {
        var limit = op.op === 'read' ? (typeof op.maxBytes === 'number' ? op.maxBytes : 1048576) : Infinity;
        if (opened.info.size > limit) throw failure('EFBIG', source + ' exceeds ' + limit + ' bytes');
        var hash = op.op === 'digest' ? crypto.createHash('sha256') : null;
        var chunks = [];
        var total = 0;
        var buffer = Buffer.alloc(1048576);
        for (;;) {
          var count = fs.readSync(opened.descriptor, buffer, 0, buffer.length, null);
          if (count <= 0) break;
          total += count;
          if (total > limit) throw failure('EFBIG', source + ' exceeds ' + limit + ' bytes');
          if (hash) hash.update(buffer.slice(0, count)); else chunks.push(Buffer.from(buffer.slice(0, count)));
        }
        var details = describe(opened.info);
        if (hash) { details.sha256 = hash.digest('hex'); details.size = total; }
        else details.data = Buffer.concat(chunks).toString('base64');
        return details;
      } finally { fs.closeSync(opened.descriptor); }
    }
    if (op.op === 'write') {
      var target = inside(op.path);
      if (op.follow === true) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        try { target = fs.realpathSync(target); } catch (error: any) { if (!error || error.code !== 'ENOENT') throw error; }
      }
      var directory = path.dirname(target);
      if (op.parents === true) fs.mkdirSync(directory, { recursive: true });
      var existing = lstatOrNull(target);
      if (existing && existing.isDirectory()) throw failure('EISDIR', target + ' is a directory');
      if (existing && op.exclusive === true) throw failure('EEXIST', target + ' already exists');
      var mode = typeof op.mode === 'number' ? op.mode & 4095 : existing && existing.isFile() ? existing.mode & 511 : 384;
      var bytes = Buffer.from(String(op.data), 'base64');
      var staged = op.exclusive === true ? target
        : path.join(directory, '.' + path.basename(target).slice(0, 100) + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
      var output = fs.openSync(staged, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, mode);
      try {
        try {
          var written = 0;
          while (written < bytes.length) written += fs.writeSync(output, bytes, written, bytes.length - written);
          fs.fchmodSync(output, mode);
          if (op.owner) {
            var own = fs.fstatSync(output);
            if (own.uid !== op.owner.uid || own.gid !== op.owner.gid) fs.fchownSync(output, op.owner.uid, op.owner.gid);
          }
          fs.fsyncSync(output);
        } finally { fs.closeSync(output); }
        if (staged !== target) fs.renameSync(staged, target);
      } catch (error) {
        try { fs.unlinkSync(staged); } catch (ignored) { /* nothing was left */ }
        throw error;
      }
      return { bytes: bytes.length, mode: mode };
    }
    if (op.op === 'mkdir') {
      var made = inside(op.path);
      var present = lstatOrNull(made);
      if (present) {
        if (!present.isDirectory()) throw failure(present.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR', made + ' is not a directory');
        if (op.exclusive === true) throw failure('EEXIST', made + ' already exists');
        return { created: false };
      }
      fs.mkdirSync(made, { recursive: op.recursive === true, mode: typeof op.mode === 'number' ? op.mode : 511 });
      if (typeof op.mode === 'number') fs.chmodSync(made, op.mode);
      var after = fs.lstatSync(made);
      if (!after.isDirectory()) throw failure('ENOTDIR', made + ' is not a directory');
      return { created: true };
    }
    if (op.op === 'rename') {
      var from = inside(op.from);
      var to = inside(op.to);
      if (op.noReplace === true && lstatOrNull(to)) throw failure('EEXIST', to + ' already exists');
      fs.renameSync(from, to);
      return {};
    }
    if (op.op === 'remove') {
      var removed = inside(op.path);
      fs.rmSync(removed, { recursive: op.recursive === true, force: true });
      return {};
    }
    if (op.op === 'list') {
      var listed = fs.readdirSync(inside(op.path), { withFileTypes: true });
      if (listed.length > 20000) throw failure('EFBIG', 'The directory has too many entries');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { entries: listed.map(function (entry: any) { return { name: entry.name, type: typeOf(entry) }; }) };
    }
    if (op.op === 'walk') {
      var root = inside(op.path);
      var maxDepth = typeof op.maxDepth === 'number' ? op.maxDepth : 8;
      var maxEntries = typeof op.maxEntries === 'number' ? op.maxEntries : 5000;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      var found: any[] = [];
      var visit = function (current: string, relative: string, depth: number): void {
        var names = fs.readdirSync(current).sort();
        for (var index = 0; index < names.length; index++) {
          var child = path.join(current, names[index]);
          var childRelative = relative ? relative + '/' + names[index] : names[index];
          var info = fs.lstatSync(child);
          if (found.length >= maxEntries) throw failure('EFBIG', 'The directory tree has too many entries');
          found.push({ path: childRelative, type: typeOf(info), size: info.size, mode: info.mode & 4095 });
          if (info.isDirectory() && depth < maxDepth) visit(child, childRelative, depth + 1);
        }
      };
      var top = fs.lstatSync(root);
      if (!top.isDirectory()) throw failure(top.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR', root + ' is not a directory');
      visit(root, '', 1);
      return { entries: found };
    }
    if (op.op === 'stat') {
      var subject = inside(op.path);
      var info = null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      try { info = op.follow === true ? fs.statSync(subject) : fs.lstatSync(subject); } catch (error: any) {
        if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
      }
      if (!info) return { exists: false };
      var stat = describe(info);
      stat.exists = true;
      return stat;
    }
    if (op.op === 'readlink') return { target: fs.readlinkSync(inside(op.path)) };
    if (op.op === 'symlink') {
      var link = inside(op.path);
      if (typeof op.target !== 'string' || !op.target || op.target.indexOf('\0') !== -1) throw failure('EINVAL', 'A link needs a target');
      var current = lstatOrNull(link);
      if (current && !current.isSymbolicLink()) throw failure('EEXIST', link + ' is not a symbolic link');
      var candidate = path.join(path.dirname(link), '.' + path.basename(link).slice(0, 100) + '.' + crypto.randomBytes(8).toString('hex') + '.link');
      fs.symlinkSync(op.target, candidate);
      try { fs.renameSync(candidate, link); } catch (error) {
        try { fs.unlinkSync(candidate); } catch (ignored) { /* nothing was left */ }
        throw error;
      }
      return {};
    }
    throw failure('EINVAL', 'Unknown file operation');
  }
  if (typeof base !== 'string' || base.charAt(0) !== '/' || base === '/' || path.resolve(base) !== base || !Array.isArray(request.ops))
    return { fatal: 'Invalid file operation request' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  var results: any[] = [];
  var stopped = false;
  for (var position = 0; position < request.ops.length; position++) {
    var op = request.ops[position];
    if (stopped) { results.push({ ok: false, code: 'ECANCELED', message: 'An earlier operation failed' }); continue; }
    try {
      var value = run(op);
      value.ok = true;
      results.push(value);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      results.push({ ok: false, code: error && typeof error.code === 'string' ? error.code : 'EIO', message: String(error && error.message ? error.message : error).slice(0, 500) });
      if (!(op && op.optional === true)) stopped = true;
    }
  }
  return { results: results };
}
/* eslint-enable no-var */

/** The program the child runs: the worker function above, a request on stdin, the results on stdout. */
export const OWNER_FS_CHILD_SCRIPT = [
  "'use strict';",
  'var __name=function(value){return value};',
  `var perform=${performOwnerFsOps.toString()};`,
  'var input=[];',
  "process.stdin.on('data',function(chunk){input.push(chunk)});",
  "process.stdin.on('end',function(){var output;",
  "try{output=perform(require('fs'),require('path'),require('crypto'),JSON.parse(Buffer.concat(input).toString('utf8')))}",
  'catch(error){output={fatal:String(error&&error.message?error.message:error).slice(0,500)}}',
  'process.stdout.write(JSON.stringify(output))});',
].join('\n');

export class OwnerFsError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'OwnerFsError'; }
}

/** What a child may inherit: nothing of the agent's own environment. */
export function ownerFsEnvironment(account: OwnerAccount): Record<string, string> {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: account.home, USER: account.name, LOGNAME: account.name, LANG: 'C' };
}

export interface OwnerFsSpawn { command: string; args: string[]; uid: number; gid: number; cwd: string; env: Record<string, string>; input: string; timeoutMs: number }
export interface OwnerFsDeps extends OwnerExecutionDeps {
  /** Runs the child and resolves with its standard output. Rejects with `code` EACCES or ENOENT when the program cannot be started. */
  spawnChild(options: OwnerFsSpawn): Promise<string>;
  /** Node.js programs to try, in order; the account must be able to execute one. */
  nodeCandidates: string[];
  /** Reads a private file of root without following links (legacy files a root agent left behind). */
  readRootOwned(path: string, maxBytes: number): Promise<Buffer>;
}

const MAX_OUTPUT_BYTES = 96 * 1024 * 1024;

function spawnOwnerChild(options: OwnerFsSpawn): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, { uid: options.uid, gid: options.gid, cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null, value = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new OwnerFsError('ETIMEDOUT', `File work as uid ${options.uid} did not finish within ${Math.round(options.timeoutMs / 1000)} s`));
    }, options.timeoutMs);
    child.on('error', error => finish(error));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) { child.kill('SIGKILL'); finish(new OwnerFsError('EFBIG', 'File work returned too much data')); return; }
      output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2000); });
    child.on('close', (code, signal) => {
      if (code === 0) finish(null, Buffer.concat(output).toString('utf8'));
      else finish(new OwnerFsError('ECHILD', `File work as uid ${options.uid} failed (${signal ?? `exit ${code}`}): ${stderr.trim().slice(-300)}`));
    });
    // A child that exits early closes its stdin; the exit status reports that failure.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}

const realFsDeps = (): Pick<OwnerFsDeps, 'spawnChild' | 'nodeCandidates' | 'readRootOwned'> => ({
  spawnChild: spawnOwnerChild,
  nodeCandidates: [...new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node'])],
  readRootOwned: readRootOwnedFile,
});

export interface OwnerFsFile extends OwnerFsStat { data: Buffer }
export interface OwnerFsReadOptions {
  maxBytes?: number;
  follow?: boolean;
  /**
   * When the account may not read the file (EACCES), read it as root if it is a regular file of
   * root's with no other link, reached without following any link. Only for files an earlier
   * root agent wrote into the tree with mode 0600; a later write replaces them with the account's own.
   */
  rootOwnedFallback?: boolean;
}
export interface OwnerFsWriteOptions { mode?: number; exclusive?: boolean; follow?: boolean; parents?: boolean; owner?: { uid: number; gid: number } }

export interface OwnerFs {
  /** The tree the operations are confined to. */
  readonly base: string;
  /** The account the work runs as, or null when it runs in the agent's own process. */
  readonly account: OwnerAccount | null;
  /** Run operations in order; stops at the first failure that is not `optional`. One result per operation. */
  batch(ops: OwnerFsOp[], timeoutMs?: number): Promise<OwnerFsResult[]>;
  read(path: string, options?: OwnerFsReadOptions): Promise<OwnerFsFile>;
  /** Like `read`; null when the file does not exist. */
  readOptional(path: string, options?: OwnerFsReadOptions): Promise<OwnerFsFile | null>;
  write(path: string, data: string | Buffer, options?: OwnerFsWriteOptions): Promise<void>;
  mkdir(path: string, options?: { mode?: number; recursive?: boolean; exclusive?: boolean }): Promise<void>;
  rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<void>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  list(path: string): Promise<Array<{ name: string; type: OwnerFsEntryType }>>;
  walk(path: string, options?: { maxDepth?: number; maxEntries?: number }): Promise<OwnerFsWalkEntry[]>;
  /** Null when nothing is there. `follow` reports what a link points to. */
  stat(path: string, options?: { follow?: boolean }): Promise<OwnerFsStat | null>;
  readlink(path: string): Promise<string>;
  symlink(path: string, target: string): Promise<void>;
  digest(path: string): Promise<string>;
}

/** The operation a write turns into: bytes travel as base64. */
export function writeOp(path: string, data: string | Buffer, options: OwnerFsWriteOptions = {}): OwnerFsOp {
  return { op: 'write', path, data: Buffer.from(data).toString('base64'), ...options };
}

/** The file a successful `read` result holds. */
export function fileOf(result: OwnerFsResult): OwnerFsFile {
  if (!result.ok) throw new OwnerFsError(result.code, result.message);
  const value = result as unknown as OwnerFsStat & { data: string };
  return { type: value.type, mode: value.mode, size: value.size, uid: value.uid, gid: value.gid, mtimeMs: value.mtimeMs, nlink: value.nlink, data: Buffer.from(value.data, 'base64') };
}

/** Throws the first failure of a batch that was not marked optional. */
export function assertBatch(ops: OwnerFsOp[], results: OwnerFsResult[]): void {
  results.forEach((result, index) => {
    if (!result.ok && ops[index]?.optional !== true) throw new OwnerFsError(result.code, result.message);
  });
}

function assertInside(base: string, path: string): void {
  if (!path.startsWith('/') || path.includes('\0') || nodePath.resolve(path) !== path) throw new OwnerFsError('EINVAL', 'A path must be absolute and normalized');
  if (path !== base && !path.startsWith(`${base}/`)) throw new OwnerFsError('EACCES', `${path} is outside ${base}`);
}

function pathsOf(op: OwnerFsOp): string[] {
  if (op.op === 'identity') return [];
  return op.op === 'rename' ? [op.from, op.to] : [op.path];
}

/**
 * File operations confined to `base`, run as the account that controls it.
 *
 * The account is chosen from who controls the path as written, never from what it resolves to
 * (see `pathController`). A root agent whose path root alone controls, and an agent that is not
 * root, work in their own process. Throws when any account could replace a component of `base`.
 */
export async function ownerFs(base: string, overrides: Partial<OwnerFsDeps> = {}): Promise<OwnerFs> {
  if (!base.startsWith('/') || base === '/' || nodePath.resolve(base) !== base) throw new OwnerFsError('EINVAL', 'The base directory must be an absolute, normalized path below /');
  const deps = { ...realFsDeps(), ...overrides };
  const account = await controllingAccount(base, overrides);

  const batch = async (ops: OwnerFsOp[], timeoutMs = 60_000): Promise<OwnerFsResult[]> => {
    for (const op of ops) for (const path of pathsOf(op)) assertInside(base, path);
    let response: OwnerFsResponse;
    if (!account) response = performOwnerFsOps(nodeFs, nodePath, nodeCrypto, { base, ops });
    else {
      // The account's files are the account's: nothing is handed over with chown.
      const request: OwnerFsRequest = { base, ops: ops.map(op => { if (op.op !== 'write' || !op.owner) return op; const { owner: _owner, ...rest } = op; return rest; }) };
      const input = JSON.stringify(request);
      let output: string | undefined;
      let unavailable: unknown;
      for (const command of deps.nodeCandidates) {
        try {
          output = await deps.spawnChild({ command, args: ['-e', OWNER_FS_CHILD_SCRIPT], uid: account.uid, gid: account.gid, cwd: '/', env: ownerFsEnvironment(account), input, timeoutMs });
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EACCES' && code !== 'ENOENT') throw error;
          unavailable = error;
        }
      }
      if (output === undefined)
        throw new OwnerFsError('ENOEXEC', `No Node.js program that ${account.name} can run was found (tried ${deps.nodeCandidates.join(', ')}): ${unavailable instanceof Error ? unavailable.message : String(unavailable)}`);
      try { response = JSON.parse(output) as OwnerFsResponse; }
      catch { throw new OwnerFsError('EPROTO', `File work as ${account.name} returned an unreadable answer`); }
    }
    if (response.fatal || !Array.isArray(response.results) || response.results.length !== ops.length)
      throw new OwnerFsError('EPROTO', response.fatal ?? 'File work returned an incomplete answer');
    return response.results;
  };
  const one = async (op: OwnerFsOp): Promise<{ ok: true } & Record<string, unknown>> => {
    const [result] = await batch([op]);
    if (!result || !result.ok) throw new OwnerFsError(result?.code ?? 'EPROTO', result?.message ?? 'File work returned no answer');
    return result;
  };
  const read = async (path: string, options: OwnerFsReadOptions = {}): Promise<OwnerFsFile> => {
    const { rootOwnedFallback, ...rest } = options;
    try { return fileOf(await one({ op: 'read', path, ...rest })); }
    catch (error) {
      if (!account || !rootOwnedFallback || !(error instanceof OwnerFsError) || error.code !== 'EACCES') throw error;
      const data = await deps.readRootOwned(path, options.maxBytes ?? 1024 * 1024);
      return { type: 'file', mode: 0o600, size: data.length, uid: 0, gid: 0, mtimeMs: 0, nlink: 1, data };
    }
  };
  return {
    base, account, batch, read,
    readOptional: async (path, options) => {
      try { return await read(path, options); }
      catch (error) { if (error instanceof OwnerFsError && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null; throw error; }
    },
    write: async (path, data, options) => { await one(writeOp(path, data, options)); },
    mkdir: async (path, options = {}) => { await one({ op: 'mkdir', path, ...options }); },
    rename: async (from, to, options = {}) => { await one({ op: 'rename', from, to, ...options }); },
    remove: async (path, options = {}) => { await one({ op: 'remove', path, ...options }); },
    list: async path => (await one({ op: 'list', path }))['entries'] as Array<{ name: string; type: OwnerFsEntryType }>,
    walk: async (path, options = {}) => (await one({ op: 'walk', path, ...options }))['entries'] as OwnerFsWalkEntry[],
    stat: async (path, options = {}) => {
      const result = await one({ op: 'stat', path, ...options });
      if (result['exists'] !== true) return null;
      const value = result as unknown as OwnerFsStat;
      return { type: value.type, mode: value.mode, size: value.size, uid: value.uid, gid: value.gid, mtimeMs: value.mtimeMs, nlink: value.nlink };
    },
    readlink: async path => String((await one({ op: 'readlink', path }))['target']),
    symlink: async (path, target) => { await one({ op: 'symlink', path, target }); },
    digest: async path => String((await one({ op: 'digest', path }))['sha256']),
  };
}

const unchangedReads = new Map<string, { stamp: string; file: OwnerFsFile }>();

/**
 * `read` for a file that is polled: when the file's own metadata (never its content) is what
 * it was at the last read, the bytes read then, as the account, are returned without starting
 * another child. A file that changed, or was swapped for anything else, is read again.
 */
export async function readUnchanged(files: OwnerFs, path: string, options: OwnerFsReadOptions = {}): Promise<OwnerFsFile> {
  if (!files.account) return files.read(path, options);
  const info = await nodeFs.promises.lstat(path).catch(() => null);
  const stamp = info ? [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode, info.uid].join(':') : '';
  const key = `${files.account.uid}\0${path}\0${options.maxBytes ?? ''}\0${options.follow === true}`;
  const cached = unchangedReads.get(key);
  if (stamp && cached?.stamp === stamp) return cached.file;
  unchangedReads.delete(key);
  const file = await files.read(path, options);
  if (stamp) {
    if (unchangedReads.size >= 256) unchangedReads.delete(unchangedReads.keys().next().value!);
    unchangedReads.set(key, { stamp, file });
  }
  return file;
}

/**
 * Remove a directory tree as the account that controls it. A recursive removal by path, done
 * as root in a directory an account owns, deletes whatever a swapped component leads to.
 */
export async function removeTree(path: string, overrides: Partial<OwnerFsDeps> = {}): Promise<void> {
  await (await ownerFs(path, overrides)).remove(path, { recursive: true });
}
