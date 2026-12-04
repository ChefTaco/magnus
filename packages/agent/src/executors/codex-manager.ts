import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, readFile, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono, type Context } from 'hono';
import { childEnvironment } from '../utils/child-env.js';
import { armChildTimeout } from '../utils/child-timeout.js';
import { requirePrivileged } from '../privileged.js';
import { runCodexUpdateWorker } from './codex-update-process.js';
import { ownerFs, removeTree } from '../utils/owner-fs.js';
import { z } from 'zod';

const CODEX_PACKAGE = '@openai/codex';
const DEVICE_LOGIN_TTL_MS = 15 * 60_000;
const RPC_TIMEOUT_MS = 20_000;
const VERSION_CACHE_MS = 10 * 60_000;

export type CodexAuthStatus =
  | 'authenticated'
  | 'not_authenticated'
  | 'wrong_auth_mode'
  | 'expired_logged_out'
  | 'error';

export interface CodexNodeState {
  installed: boolean;
  user: string;
  userHome: string;
  codexHome: string;
  codexBin: string | null;
  version: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  provenance: CodexProvenance;
  updateSupported: boolean;
  auth: {
    status: CodexAuthStatus;
    mode: 'chatgpt' | 'apiKey' | 'other' | null;
    oauth: boolean;
    tokenExpiresAt: string | null;
    tokenExpired: boolean | null;
    refreshTokenPresent: boolean;
    lastRefreshAt: string | null;
    planType: string | null;
    autoLoggedOut: boolean;
    message: string;
  };
  checkedAt: string;
  error: string | null;
}

export interface CodexDeviceAuthSession {
  id: string;
  status: 'pending' | 'completed' | 'failed' | 'expired' | 'cancelled';
  verificationUrl: string;
  userCode: string;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
  error: string | null;
}

interface CodexTarget {
  user: string;
  home: string;
  codexHome: string;
  bin: string | null;
  provenance: CodexProvenance;
}

export type CodexProvenance = 'standalone' | 'npm' | 'nvm' | 'fnm' | 'asdf' | 'mise' | 'volta' | 'pnpm' | 'bun' | 'nix' | 'snap' | 'unknown';

export function codexProvenance(bin: string | null, resolvedBin: string | null, codexHome: string): CodexProvenance {
  if (!bin) return 'unknown';
  if (resolvedBin && isStandaloneCodexInstall(codexHome, resolvedBin)) return 'standalone';
  if (bin.includes('/.volta/')) return 'volta';
  if (bin.includes('/.bun/')) return 'bun';
  if (bin.includes('/.nix-profile/') || bin.startsWith('/nix/')) return 'nix';
  if (bin.startsWith('/snap/')) return 'snap';
  if (bin.includes('/.local/share/pnpm/')) return 'pnpm';
  if (bin.includes('/.asdf/')) return 'asdf';
  if (bin.includes('/.local/share/mise/')) return 'mise';
  const prefix = codexNpmInstallPrefix(bin);
  const npmOwned = prefix && resolvedBin?.startsWith(`${prefix}/lib/node_modules/@openai/codex/`);
  if (bin.includes('/.nvm/')) return npmOwned ? 'nvm' : 'unknown';
  if (bin.includes('/.fnm/') || bin.includes('/.local/share/fnm/')) return npmOwned ? 'fnm' : 'unknown';
  // A generic /bin path is not evidence of npm ownership. Require the actual
  // executable to live under the matching prefix's npm package directory.
  if (npmOwned) return 'npm';
  return 'unknown';
}

export function codexUpdateSupported(provenance: CodexProvenance): boolean {
  return provenance === 'standalone' || provenance === 'npm' || provenance === 'nvm' || provenance === 'fnm';
}

export function codexTargetEnvironment(home: string, codexHome: string): Record<string, string> {
  const environment: Record<string, string> = { HOME: home };
  // Codex creates its default home on first use. Explicitly pointing CODEX_HOME
  // at that not-yet-created directory makes current clients reject startup,
  // which prevents Magnus from offering the initial device-login flow.
  if (codexHome !== `${home}/.codex`) environment['CODEX_HOME'] = codexHome;
  return environment;
}

interface RpcEnvelope {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { message?: string };
  params?: unknown;
}

interface ManagedDeviceSession {
  public: CodexDeviceAuthSession;
  user: string;
  loginId: string;
  rpc: CodexRpcSession;
  timeout: ReturnType<typeof setTimeout>;
}

const deviceSessions = new Map<string, ManagedDeviceSession>();
const FINISHED_DEVICE_SESSION_RETENTION_MS = 60 * 60 * 1000;
const activeSessionByUser = new Map<string, string>();
let latestVersionCache: { value: string | null; at: number } | null = null;
let updateInFlight: Promise<CodexNodeState> | null = null;

function safeMessage(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text
    .replace(/(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 1000);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function executableByUser(user: string, path: string): Promise<boolean> {
  if (process.getuid?.() !== 0 || user === 'root') return exists(path);
  return new Promise((resolve) => {
    const child = spawn('/usr/sbin/runuser', ['-u', user, '--', '/usr/bin/test', '-x', path], {
      stdio: 'ignore',
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

export function codexVersionManagerPaths(root: string, versions: string[], suffix = 'bin/codex'): string[] {
  return [...versions]
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true, sensitivity: 'base' }))
    .map((version) => join(root, version, suffix));
}

export function codexNpmInstallPrefix(codexBin: string): string | null {
  const binDirectory = dirname(codexBin);
  return binDirectory.endsWith('/bin') ? dirname(binDirectory) : null;
}

export function codexNpmCandidates(codexBin: string | null): string[] {
  return [...new Set([
    codexBin ? join(dirname(codexBin), 'npm') : null,
    '/usr/bin/npm',
    '/usr/local/bin/npm',
  ].filter((candidate): candidate is string => Boolean(candidate)))];
}

async function versionManagerPaths(home: string): Promise<string[]> {
  const layouts = [
    { root: `${home}/.nvm/versions/node`, suffix: 'bin/codex' },
    { root: `${home}/.local/share/fnm/node-versions`, suffix: 'installation/bin/codex' },
    { root: `${home}/.fnm/node-versions`, suffix: 'installation/bin/codex' },
    { root: `${home}/.asdf/installs/nodejs`, suffix: 'bin/codex' },
    { root: `${home}/.local/share/mise/installs/node`, suffix: 'bin/codex' },
  ];
  const paths: string[] = [];
  for (const layout of layouts) {
    try {
      const entries = await readdir(layout.root, { withFileTypes: true });
      paths.push(...codexVersionManagerPaths(
        layout.root,
        entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name),
        layout.suffix,
      ));
    } catch {
      // A missing version manager is the normal case on most nodes.
    }
  }
  return paths;
}

/**
 * The account whose Codex CLI is managed: `CODEX_USER`, else `HERMES_USER` (or the older
 * `HERMES_OWNER`). Without one, an agent that is not root manages its own account's Codex. A root
 * agent manages none: it never takes the account from `SUDO_USER` or `USER` (whoever started it by
 * hand), and never falls back to running an agent CLI as root because nothing was configured.
 */
export function codexOwnerName(env: NodeJS.ProcessEnv = process.env, uid: number | undefined = process.getuid?.(), ownName: () => string = () => userInfo().username): string | null {
  const configured = [env['CODEX_USER'], env['HERMES_USER'], env['HERMES_OWNER']].find((value): value is string => Boolean(value?.trim()))?.trim();
  const name = configured ?? (uid === 0 ? null : ownName());
  return name && /^[a-z_][a-z0-9_.-]{0,31}\$?$/i.test(name) ? name : null;
}

export const CODEX_OWNER_NOT_CONFIGURED = 'Codex is not managed on this node: set CODEX_USER to the account that owns the Codex CLI (CODEX_USER=root for root\'s own).';

async function resolveUser(): Promise<{ user: string; home: string } | null> {
  const requested = codexOwnerName();
  if (!requested) return null;

  try {
    const passwd = await readFile('/etc/passwd', 'utf8');
    const row = passwd.split('\n').find((line) => line.split(':')[0] === requested);
    const home = row?.split(':')[5];
    if (home) return { user: requested, home };
  } catch {
    // Minimal containers may not expose /etc/passwd.
  }
  return { user: requested, home: requested === 'root' ? '/root' : `/home/${requested}` };
}

async function resolveTarget(): Promise<CodexTarget> {
  const identity = await resolveUser();
  // No owner: nothing is looked for, and nothing is run.
  if (!identity) return { user: '', home: '', codexHome: '', bin: null, provenance: 'unknown' };
  const codexHome = process.env['CODEX_HOME']?.trim() || `${identity.home}/.codex`;
  const candidates = [
    process.env['CODEX_BIN'],
    '/usr/bin/codex',
    '/usr/local/bin/codex',
    `${identity.home}/.npm-global/bin/codex`,
    `${identity.home}/.local/bin/codex`,
    `${identity.home}/.local/share/pnpm/codex`,
    `${identity.home}/.volta/bin/codex`,
    `${identity.home}/.bun/bin/codex`,
    `${identity.home}/.asdf/shims/codex`,
    `${identity.home}/.local/share/mise/shims/codex`,
    `${identity.home}/.nix-profile/bin/codex`,
    '/nix/var/nix/profiles/default/bin/codex',
    '/snap/bin/codex',
    ...await versionManagerPaths(identity.home),
  ].filter((value): value is string => Boolean(value));
  let bin: string | null = null;
  for (const candidate of new Set(candidates)) {
    if (await executableByUser(identity.user, candidate)) {
      bin = candidate;
      break;
    }
  }
  const resolvedBin = bin ? await realpath(bin).catch(() => bin) : null;
  return { ...identity, codexHome, bin, provenance: codexProvenance(bin, resolvedBin, codexHome) };
}

function spawnForTarget(target: CodexTarget, command: string, args: string[]): ChildProcessWithoutNullStreams {
  const targetEnvironment = codexTargetEnvironment(target.home, target.codexHome);
  const environment = Object.entries(targetEnvironment).map(([key, value]) => `${key}=${value}`);
  if (process.getuid?.() === 0 && target.user !== 'root') {
    return spawn('/usr/sbin/runuser', [
      '-u', target.user, '--', '/usr/bin/env',
      '-u', 'OPENAI_API_KEY', '-u', 'CODEX_ACCESS_TOKEN', '-u', 'CODEX_HOME',
      ...environment, command, ...args,
    ], {
      env: childEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  const childEnv = childEnvironment(targetEnvironment);
  delete childEnv['OPENAI_API_KEY'];
  delete childEnv['CODEX_ACCESS_TOKEN'];
  if (!targetEnvironment['CODEX_HOME']) delete childEnv['CODEX_HOME'];
  return spawn(command, args, {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function runForTarget(
  target: CodexTarget,
  command: string,
  args: string[],
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawnForTarget(target, command, args);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const disarm = armChildTimeout(child, timeoutMs, () => { timedOut = true; });
    child.stdout.on('data', (chunk: Buffer) => { stdout = `${stdout}${chunk.toString()}`.slice(-64_000); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString()}`.slice(-64_000); });
    child.on('error', (error) => {
      disarm();
      resolve({ code: 127, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      disarm();
      resolve({ code: timedOut ? 124 : code ?? 1, stdout, stderr: timedOut ? `${stderr}\nCommand timed out` : stderr });
    });
  });
}

export function parseCodexVersion(value: string): string | null {
  return value.match(/(?:codex-cli\s+)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? null;
}

function versionParts(version: string): number[] {
  return version.split('-', 1)[0]!.split('.').map((part) => Number.parseInt(part, 10) || 0);
}

export function isVersionBehind(current: string | null, latest: string | null): boolean {
  if (!current || !latest) return false;
  const left = versionParts(current);
  const right = versionParts(latest);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

export function parseNpmCodexVersion(value: string): string | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    const values = typeof parsed === 'string'
      ? [parsed]
      : Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    const versions = values.map(parseCodexVersion).filter((version): version is string => Boolean(version));
    return versions.reduce<string | null>((latest, version) => (
      latest === null || isVersionBehind(latest, version) ? version : latest
    ), null);
  } catch {
    return parseCodexVersion(value);
  }
}

export function isStandaloneCodexInstall(codexHome: string, resolvedBin: string): boolean {
  const standaloneRoot = join(codexHome, 'packages', 'standalone');
  return resolvedBin === join(standaloneRoot, 'current', 'bin', 'codex')
    || resolvedBin.startsWith(`${join(standaloneRoot, 'releases')}/`);
}

export function decodeJwtExpiration(token: string | null | undefined): string | null {
  if (!token) return null;
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const payload = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? new Date(payload.exp * 1000).toISOString()
      : null;
  } catch {
    return null;
  }
}

class CodexRpcSession {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  readonly #listeners = new Set<(message: RpcEnvelope) => void>();
  readonly #exitListeners = new Set<() => void>();
  #buffer = '';
  #nextId = 1;
  #stderr = '';
  #closed = false;

  constructor(target: CodexTarget) {
    if (!target.bin) throw new Error('Codex CLI is not installed');
    this.#child = spawnForTarget(target, target.bin, ['app-server']);
    this.#child.stdout.on('data', (chunk: Buffer) => this.#consume(chunk.toString()));
    this.#child.stderr.on('data', (chunk: Buffer) => { this.#stderr = `${this.#stderr}${chunk.toString()}`.slice(-4000); });
    this.#child.on('error', (error) => this.#failAll(error));
    this.#child.on('close', (code) => {
      this.#failAll(new Error(`Codex app-server exited with code ${code ?? 1}: ${safeMessage(this.#stderr)}`));
      for (const listener of this.#exitListeners) listener();
    });
  }

  /** Called once the app-server process has exited, for any reason. */
  onExit(listener: () => void): void {
    this.#exitListeners.add(listener);
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'magnus', title: 'Magnus Fleet Manager', version: '1.0.0' },
      capabilities: { optOutNotificationMethods: ['thread/started', 'item/agentMessage/delta'] },
    });
    this.notify('initialized', {});
  }

  onNotification(listener: (message: RpcEnvelope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error('Codex app-server session is closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.#write({ method, params });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#child.stdin.end();
    this.#child.kill('SIGTERM');
    const child = this.#child;
    if (child.exitCode === null && child.signalCode === null) {
      const hardKill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 5000);
      hardKill.unref();
      child.once('exit', () => clearTimeout(hardKill));
    }
    this.#failAll(new Error('Codex app-server session closed'));
  }

  #write(message: RpcEnvelope): void {
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    while (true) {
      const newline = this.#buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) continue;
      let message: RpcEnvelope;
      try { message = JSON.parse(line) as RpcEnvelope; } catch { continue; }
      if (typeof message.id === 'number') {
        const pending = this.#pending.get(message.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.#pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message ?? 'Codex app-server request failed'));
        else pending.resolve(message.result);
      } else if (message.method) {
        for (const listener of this.#listeners) listener(message);
      }
    }
  }

  #failAll(error: Error): void {
    if (this.#closed && this.#pending.size === 0) return;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

async function openRpc(target: CodexTarget): Promise<CodexRpcSession> {
  const rpc = new CodexRpcSession(target);
  try {
    await rpc.initialize();
    return rpc;
  } catch (error) {
    rpc.close();
    throw error;
  }
}

async function readAuthMetadata(target: CodexTarget): Promise<{
  mode: string | null;
  expiresAt: string | null;
  refreshTokenPresent: boolean;
  lastRefreshAt: string | null;
}> {
  try {
    const raw = JSON.parse(await readFile(`${target.codexHome}/auth.json`, 'utf8')) as {
      auth_mode?: unknown;
      tokens?: { access_token?: unknown; refresh_token?: unknown };
      last_refresh?: unknown;
    };
    return {
      mode: typeof raw.auth_mode === 'string' ? raw.auth_mode : null,
      expiresAt: decodeJwtExpiration(typeof raw.tokens?.access_token === 'string' ? raw.tokens.access_token : null),
      refreshTokenPresent: typeof raw.tokens?.refresh_token === 'string' && raw.tokens.refresh_token.length > 0,
      lastRefreshAt: typeof raw.last_refresh === 'string' ? raw.last_refresh : null,
    };
  } catch {
    return { mode: null, expiresAt: null, refreshTokenPresent: false, lastRefreshAt: null };
  }
}

async function latestCodexVersion(refresh = false, target?: CodexTarget): Promise<string | null> {
  if (!refresh && latestVersionCache && Date.now() - latestVersionCache.at < VERSION_CACHE_MS) return latestVersionCache.value;
  const owner = target ?? await resolveUser();
  if (!owner || !owner.user) return null;
  const identity = target ?? { ...owner, codexHome: '', bin: null, provenance: 'unknown' as const };
  const queryTarget: CodexTarget = {
    ...identity,
    codexHome: identity.codexHome || `${identity.home}/.codex`,
    bin: null,
  };
  let npmBin: string | null = null;
  for (const candidate of codexNpmCandidates(target?.bin ?? null)) {
    if (await executableByUser(identity.user, candidate)) {
      npmBin = candidate;
      break;
    }
  }
  if (!npmBin) {
    latestVersionCache = { value: null, at: Date.now() };
    return null;
  }
  const npmCache = join(tmpdir(), `magnus-codex-npm-cache-${identity.user}`);
  const result = await runForTarget(queryTarget, npmBin, ['view', CODEX_PACKAGE, 'version', '--json', '--cache', npmCache], 20_000);
  let value: string | null = null;
  if (result.code === 0) {
    value = parseNpmCodexVersion(result.stdout);
  }
  latestVersionCache = { value, at: Date.now() };
  return value;
}

function accountType(result: unknown): { type: string | null; planType: string | null } {
  if (!result || typeof result !== 'object') return { type: null, planType: null };
  const account = (result as { account?: unknown }).account;
  if (!account || typeof account !== 'object') return { type: null, planType: null };
  const record = account as Record<string, unknown>;
  return {
    type: typeof record['type'] === 'string' ? record['type'] : null,
    planType: typeof record['planType'] === 'string' ? record['planType'] : null,
  };
}

async function logoutWithRpc(target: CodexTarget, existing?: CodexRpcSession): Promise<void> {
  const rpc = existing ?? await openRpc(target);
  try {
    await rpc.request('account/logout');
  } finally {
    if (!existing) rpc.close();
  }
}

export async function collectCodexState(refreshLatest = false): Promise<CodexNodeState> {
  const checkedAt = new Date().toISOString();
  const target = await resolveTarget();
  if (!target.bin) {
    return {
      installed: false,
      user: target.user,
      userHome: target.home,
      codexHome: target.codexHome,
      codexBin: null,
      version: null,
      latestVersion: await latestCodexVersion(refreshLatest, target),
      updateAvailable: false,
      provenance: target.provenance, updateSupported: false,
      auth: {
        status: 'not_authenticated', mode: null, oauth: false, tokenExpiresAt: null,
        tokenExpired: null, refreshTokenPresent: false, lastRefreshAt: null,
        planType: null, autoLoggedOut: false, message: target.user ? 'Codex CLI is not installed.' : CODEX_OWNER_NOT_CONFIGURED,
      },
      checkedAt,
      error: null,
    };
  }

  const [versionResult, latestVersion] = await Promise.all([
    runForTarget(target, target.bin, ['--version']),
    latestCodexVersion(refreshLatest, target),
  ]);
  const version = versionResult.code === 0 ? parseCodexVersion(versionResult.stdout || versionResult.stderr) : null;
  let rpc: CodexRpcSession | null = null;
  try {
    rpc = await openRpc(target);
    const metadata = await readAuthMetadata(target);
    const tokenExpired = metadata.expiresAt ? Date.parse(metadata.expiresAt) <= Date.now() : null;
    if (metadata.mode === 'chatgpt' && tokenExpired === true) {
      await logoutWithRpc(target, rpc);
      console.warn(`[codex-manager] Logged out expired Codex OAuth credentials for ${target.user}`);
      return {
        installed: true, user: target.user, userHome: target.home, codexHome: target.codexHome,
        codexBin: target.bin, version, latestVersion, provenance: target.provenance, updateSupported: codexUpdateSupported(target.provenance), updateAvailable: codexUpdateSupported(target.provenance) && isVersionBehind(version, latestVersion),
        auth: {
          status: 'expired_logged_out', mode: 'chatgpt', oauth: false,
          tokenExpiresAt: metadata.expiresAt, tokenExpired: true,
          refreshTokenPresent: false, lastRefreshAt: metadata.lastRefreshAt,
          planType: null, autoLoggedOut: true,
          message: 'The OAuth access token expired and Codex was logged out.',
        },
        checkedAt, error: null,
      };
    }
    let accountResult: unknown = null;
    let accountError: Error | null = null;
    try {
      accountResult = await rpc.request('account/read', { refreshToken: false });
    } catch (error) {
      accountError = error instanceof Error ? error : new Error(String(error));
    }
    const account = accountType(accountResult);
    const mode = account.type === 'chatgpt' ? 'chatgpt' : account.type === 'apiKey' ? 'apiKey' : account.type ? 'other' : null;
    const authenticated = mode === 'chatgpt' && tokenExpired === false && metadata.refreshTokenPresent;
    const status: CodexAuthStatus = authenticated
      ? 'authenticated'
      : mode && mode !== 'chatgpt' ? 'wrong_auth_mode'
        : accountError ? 'error' : 'not_authenticated';
    const message = authenticated
      ? 'ChatGPT OAuth is active and the access token is current.'
      : status === 'wrong_auth_mode' ? 'Codex is authenticated, but not with ChatGPT OAuth.'
        : accountError ? `Codex OAuth validation failed: ${safeMessage(accountError)}`
          : 'Codex is not authenticated with ChatGPT OAuth.';
    return {
      installed: true, user: target.user, userHome: target.home, codexHome: target.codexHome,
      codexBin: target.bin, version, latestVersion, provenance: target.provenance, updateSupported: codexUpdateSupported(target.provenance), updateAvailable: codexUpdateSupported(target.provenance) && isVersionBehind(version, latestVersion),
      auth: {
        status, mode, oauth: authenticated, tokenExpiresAt: metadata.expiresAt,
        tokenExpired, refreshTokenPresent: metadata.refreshTokenPresent,
        lastRefreshAt: metadata.lastRefreshAt, planType: account.planType,
        autoLoggedOut: false, message,
      },
      checkedAt, error: accountError ? safeMessage(accountError) : null,
    };
  } catch (error) {
    const metadata = await readAuthMetadata(target);
    const tokenExpired = metadata.expiresAt ? Date.parse(metadata.expiresAt) <= Date.now() : null;
    return {
      installed: true, user: target.user, userHome: target.home, codexHome: target.codexHome,
      codexBin: target.bin, version, latestVersion, provenance: target.provenance, updateSupported: codexUpdateSupported(target.provenance), updateAvailable: codexUpdateSupported(target.provenance) && isVersionBehind(version, latestVersion),
      auth: {
        status: 'error', mode: metadata.mode === 'chatgpt' ? 'chatgpt' : metadata.mode ? 'other' : null,
        oauth: false, tokenExpiresAt: metadata.expiresAt, tokenExpired,
        refreshTokenPresent: metadata.refreshTokenPresent, lastRefreshAt: metadata.lastRefreshAt,
        planType: null, autoLoggedOut: false,
        message: `Codex authentication could not be verified: ${safeMessage(error)}`,
      },
      checkedAt, error: safeMessage(error),
    };
  } finally {
    rpc?.close();
  }
}

/**
 * What the Control API may say about an update: the exact version to install and the integrity
 * of its package (`sha512-…`, as the registry publishes it). With a version, nothing else is
 * installed; with an integrity, the package must have it. Without either, the agent installs the
 * registry's latest version, as before, but still verifies it.
 */
export const codexUpdateRequestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'version must be an exact version').max(64).optional(),
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/, 'integrity must be a sha512 integrity string').optional(),
}).strict().refine(value => !value.integrity || Boolean(value.version), 'integrity needs the version it belongs to');
export type CodexUpdateRequest = z.infer<typeof codexUpdateRequestSchema>;

/** The request as the supervised worker receives it (see codex-update-process.ts). */
export function codexUpdateRequestFromEnvironment(env: NodeJS.ProcessEnv = process.env): CodexUpdateRequest & { requireSignatures: boolean } {
  const request = codexUpdateRequestSchema.parse({
    ...(env['CODEX_UPDATE_VERSION'] ? { version: env['CODEX_UPDATE_VERSION'] } : {}),
    ...(env['CODEX_UPDATE_INTEGRITY'] ? { integrity: env['CODEX_UPDATE_INTEGRITY'] } : {}),
  });
  return { ...request, requireSignatures: env['CODEX_UPDATE_REQUIRE_SIGNATURES'] !== 'false' };
}

export async function updateCodex(request: CodexUpdateRequest = {}): Promise<CodexNodeState> {
  if (updateInFlight) return updateInFlight;
  updateInFlight = (async () => {
    const target = await resolveTarget();
    if (!target.user) throw new Error(CODEX_OWNER_NOT_CONFIGURED);
    const output = await runCodexUpdateWorker(target, request);
    const state = JSON.parse(output) as CodexNodeState;
    if (!state.installed || typeof state.version !== 'string' || state.codexBin !== target.bin || state.user !== target.user)
      throw new Error('Codex update worker returned an invalid installation state');
    latestVersionCache = null;
    return state;
  })().finally(() => { updateInFlight = null; });
  return updateInFlight;
}

type StepResult = { code: number; stdout: string; stderr: string };

/**
 * Check a release before it is installed globally: install exactly `version` into a throwaway
 * directory without running its scripts, compare the integrity npm recorded for the package with
 * the one the Control API sent (when it sent one), and verify the registry signatures of the
 * package and its dependencies with `npm audit signatures`. Returns the package's integrity.
 * Nothing is installed globally when this throws.
 */
export async function verifyCodexRelease(input: {
  version: string; integrity?: string | undefined; requireSignatures: boolean; stage: string;
  /** Runs npm with these arguments as the account the installation belongs to. */
  npm(args: string[], timeoutMs: number): Promise<StepResult>;
  /** Writes the stage's package.json and reads back its package-lock.json, as that account. */
  write(path: string, content: string): Promise<void>;
  read(path: string): Promise<string>;
}): Promise<{ integrity: string }> {
  await input.write(join(input.stage, 'package.json'), `${JSON.stringify({ name: 'magnus-codex-verification', private: true, dependencies: { [CODEX_PACKAGE]: input.version } })}\n`);
  const installed = await input.npm(['install', '--prefix', input.stage, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], 5 * 60_000);
  if (installed.code !== 0) throw new Error(`Codex ${input.version} could not be fetched for verification: ${safeMessage(installed.stderr || installed.stdout)}`);
  let entry: { version?: unknown; integrity?: unknown } | undefined;
  try {
    entry = (JSON.parse(await input.read(join(input.stage, 'package-lock.json'))) as { packages?: Record<string, { version?: unknown; integrity?: unknown }> })
      .packages?.[`node_modules/${CODEX_PACKAGE}`];
  } catch { entry = undefined; }
  if (!entry || entry.version !== input.version || typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity))
    throw new Error(`npm did not record ${CODEX_PACKAGE}@${input.version} with a sha512 integrity; nothing was installed`);
  if (input.integrity && entry.integrity !== input.integrity)
    throw new Error(`The registry's ${CODEX_PACKAGE}@${input.version} has integrity ${entry.integrity.slice(0, 20)}…, not the requested ${input.integrity.slice(0, 20)}…; nothing was installed`);
  if (input.requireSignatures) {
    const audit = await input.npm(['audit', 'signatures', '--prefix', input.stage, '--omit=dev'], 3 * 60_000);
    if (audit.code !== 0)
      throw new Error(`Registry signatures of ${CODEX_PACKAGE}@${input.version} could not be verified; nothing was installed. `
        + `npm audit signatures (npm 8.15 or later) said: ${safeMessage(audit.stderr || audit.stdout)}. `
        + 'A registry that publishes no signatures needs MAGNUS_AGENT_UPGRADE_REQUIRE_PROVENANCE=false.');
  }
  return { integrity: entry.integrity };
}

/** Internal worker entry point. The HTTP route always uses the supervised wrapper. */
export async function updateCodexInProcess(): Promise<CodexNodeState> {
  const request = codexUpdateRequestFromEnvironment();
  const target = await resolveTarget();
  if (!target.bin) throw new Error('Codex CLI is not installed');
  if (!codexUpdateSupported(target.provenance)) throw new Error(`Codex installation is read-only (${target.provenance})`);
  if (target.provenance === 'standalone') {
    // The standalone build updates itself and takes no version: a pinned request cannot be honoured.
    if (request.version) throw new Error('A standalone Codex installation updates itself to its latest release; a pinned version cannot be installed. Nothing was changed.');
    const result = await runForTarget(target, target.bin, ['update'], 10 * 60_000);
    if (result.code !== 0) throw new Error(`Codex update failed: ${safeMessage(result.stderr || result.stdout)}`);
    latestVersionCache = null;
    const after = await resolveTarget();
    if (after.bin !== target.bin || after.provenance !== target.provenance) throw new Error('Codex update changed executable ownership');
    return collectCodexState(true);
  }
  const version = request.version ?? await latestCodexVersion(true, target);
  if (!version) throw new Error('Could not resolve the latest Codex CLI version');
  const runAsRoot = target.bin === '/usr/bin/codex' || target.bin === '/usr/local/bin/codex';
  const installTarget = runAsRoot ? { ...target, user: 'root', home: '/root', codexHome: '/root/.codex' } : target;
  const siblingNpm = join(dirname(target.bin), 'npm');
  const npmBin = await executableByUser(installTarget.user, siblingNpm)
    ? siblingNpm
    : await exists('/usr/bin/npm') ? '/usr/bin/npm' : '/usr/local/bin/npm';
  const npmPrefix = codexNpmInstallPrefix(target.bin);
  if (!npmPrefix) {
    throw new Error(`Codex update is not supported for installation path ${target.bin}`);
  }
  const npmCache = join(tmpdir(), `magnus-codex-npm-cache-${installTarget.user}`);
  // magnus-agent runs with UMask=0077. npm's global package must remain
  // executable by the unprivileged Codex account, so set a bounded standard
  // install umask only for this child process.
  const npm = (args: string[], timeoutMs: number): Promise<StepResult> => runForTarget(
    installTarget,
    '/bin/sh',
    ['-c', 'umask 022; PATH="$1:$PATH"; export PATH; shift; exec "$@"', 'magnus-codex-update', dirname(target.bin!), npmBin, ...args, '--cache', npmCache],
    timeoutMs,
  );
  // Verified before anything is installed globally: the exact version, its integrity and the registry's signatures.
  // The account the installation belongs to makes the throwaway directory, and reads and writes in it.
  const made = await runForTarget(installTarget, '/usr/bin/mktemp', ['-d', join(tmpdir(), 'magnus-codex-verify-XXXXXXXXXX')], 10_000);
  const stage = made.stdout.trim();
  if (made.code !== 0 || !/^\/[A-Za-z0-9_./-]+\/magnus-codex-verify-[A-Za-z0-9]{10}$/.test(stage)) throw new Error('Codex update could not create its verification directory');
  try {
    const files = await ownerFs(stage);
    await verifyCodexRelease({
      version, integrity: request.integrity, requireSignatures: request.requireSignatures, stage, npm,
      write: (path, content) => files.write(path, content, { mode: 0o644 }),
      read: async path => (await files.read(path, { maxBytes: 8 * 1024 * 1024 })).data.toString('utf8'),
    });
  } finally { await removeTree(stage).catch(() => undefined); }
  const result = await npm(['install', '--global', '--prefix', npmPrefix, `${CODEX_PACKAGE}@${version}`], 10 * 60_000);
  if (result.code !== 0) throw new Error(`Codex update failed: ${safeMessage(result.stderr || result.stdout)}`);
  const after = await resolveTarget();
  if (after.bin !== target.bin || after.provenance !== target.provenance) throw new Error('Codex update changed executable ownership');
  latestVersionCache = request.version ? null : { value: version, at: Date.now() };
  const state = await collectCodexState();
  // A release the Control API named must be the one that now runs.
  if (request.version && state.version !== version) throw new Error(`Codex reports version ${state.version ?? 'unknown'} after the update, not the requested ${version}`);
  return state;
}

export async function logoutCodex(): Promise<CodexNodeState> {
  const target = await resolveTarget();
  if (!target.bin) throw new Error('Codex CLI is not installed');
  const existingId = activeSessionByUser.get(target.user);
  if (existingId) await cancelDeviceAuth(existingId);
  await logoutWithRpc(target);
  return collectCodexState();
}

function finishDeviceSession(managed: ManagedDeviceSession, status: CodexDeviceAuthSession['status'], error: string | null): void {
  if (managed.public.status !== 'pending') return;
  clearTimeout(managed.timeout);
  managed.public.status = status;
  managed.public.completedAt = new Date().toISOString();
  managed.public.error = error;
  if (activeSessionByUser.get(managed.user) === managed.public.id) activeSessionByUser.delete(managed.user);
  managed.rpc.close();
  // Keep the terminal status pollable for a while, then forget it.
  setTimeout(() => deviceSessions.delete(managed.public.id), FINISHED_DEVICE_SESSION_RETENTION_MS).unref();
}

export async function startDeviceAuth(): Promise<CodexDeviceAuthSession> {
  const target = await resolveTarget();
  if (!target.bin) throw new Error('Codex CLI is not installed');
  const existingId = activeSessionByUser.get(target.user);
  if (existingId) {
    const existing = deviceSessions.get(existingId);
    if (existing?.public.status === 'pending') return { ...existing.public };
  }

  const rpc = await openRpc(target);
  const result = await rpc.request('account/login/start', { type: 'chatgptDeviceCode' }) as Record<string, unknown>;
  const loginId = typeof result?.['loginId'] === 'string' ? result['loginId'] : '';
  const verificationUrl = typeof result?.['verificationUrl'] === 'string' ? result['verificationUrl'] : '';
  const userCode = typeof result?.['userCode'] === 'string' ? result['userCode'] : '';
  if (!loginId || !verificationUrl || !userCode) {
    rpc.close();
    throw new Error('Codex did not return a complete device authorization request');
  }

  const id = randomUUID();
  const now = Date.now();
  const publicSession: CodexDeviceAuthSession = {
    id, status: 'pending', verificationUrl, userCode,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + DEVICE_LOGIN_TTL_MS).toISOString(),
    completedAt: null, error: null,
  };
  const managed = { public: publicSession, user: target.user, loginId, rpc, timeout: setTimeout(() => {}, DEVICE_LOGIN_TTL_MS) };
  clearTimeout(managed.timeout);
  managed.timeout = setTimeout(() => {
    void rpc.request('account/login/cancel', { loginId }, 5000).catch(() => {});
    finishDeviceSession(managed, 'expired', 'Device code expired before authorization completed.');
  }, DEVICE_LOGIN_TTL_MS);
  rpc.onNotification((message) => {
    if (message.method !== 'account/login/completed' || !message.params || typeof message.params !== 'object') return;
    const params = message.params as Record<string, unknown>;
    if (params['loginId'] !== loginId) return;
    const success = params['success'] === true;
    finishDeviceSession(managed, success ? 'completed' : 'failed', success ? null : safeMessage(params['error'] ?? 'Device login failed'));
  });
  rpc.onExit(() => finishDeviceSession(managed, 'failed', 'Codex app-server exited before authorization completed.'));
  deviceSessions.set(id, managed);
  activeSessionByUser.set(target.user, id);
  return { ...publicSession };
}

export function getDeviceAuth(id: string): CodexDeviceAuthSession | null {
  const session = deviceSessions.get(id);
  return session ? { ...session.public } : null;
}

export async function cancelDeviceAuth(id: string): Promise<CodexDeviceAuthSession | null> {
  const managed = deviceSessions.get(id);
  if (!managed) return null;
  if (managed.public.status === 'pending') {
    await managed.rpc.request('account/login/cancel', { loginId: managed.loginId }, 5000).catch(() => {});
    finishDeviceSession(managed, 'cancelled', 'Device login was cancelled.');
  }
  return { ...managed.public };
}

export const codexRoutes = new Hono();

function errorResponse(c: Context, error: unknown): Response {
  return c.json({ success: false, error: { code: 'CODEX_OPERATION_FAILED', message: safeMessage(error) } }, 500);
}

codexRoutes.get('/state', async (c) => {
  try { return c.json({ success: true, data: await collectCodexState(c.req.query('refreshLatest') === 'true') }); }
  catch (error) { return errorResponse(c, error); }
});

codexRoutes.post('/update', requirePrivileged('codex-update'), async (c) => {
  if (process.env['MAGNUS_EXECUTION_SUPERVISOR_ENABLED'] !== 'true')
    return c.json({ success: false, error: { code: 'CODEX_UPDATE_SUPERVISOR_REQUIRED',
      message: 'Codex updates require MAGNUS_EXECUTION_SUPERVISOR_ENABLED=true; no update started' } }, 409);
  // The Control API may name the exact release; a request without a body installs the latest one.
  const text = await c.req.text();
  let body: unknown = {};
  if (text.trim()) {
    try { body = JSON.parse(text) as unknown; }
    catch { return c.json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The request body is not JSON' } }, 400); } // no-reason-needed: the answer says what is wrong
  }
  const parsed = codexUpdateRequestSchema.safeParse(body ?? {});
  if (!parsed.success) return c.json({ success: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues.map(issue => issue.message).join('; ') } }, 400);
  try { return c.json({ success: true, data: await updateCodex(parsed.data) }); }
  catch (error) { return errorResponse(c, error); }
});

codexRoutes.post('/logout', async (c) => {
  try { return c.json({ success: true, data: await logoutCodex() }); }
  catch (error) { return errorResponse(c, error); }
});

codexRoutes.post('/device-auth', async (c) => {
  try { return c.json({ success: true, data: await startDeviceAuth() }); }
  catch (error) { return errorResponse(c, error); }
});

codexRoutes.get('/device-auth/:id', (c) => {
  const session = getDeviceAuth(c.req.param('id'));
  return session
    ? c.json({ success: true, data: session })
    : c.json({ success: false, error: { code: 'NOT_FOUND', message: 'Device login session not found' } }, 404);
});

codexRoutes.post('/device-auth/:id/cancel', async (c) => {
  const session = await cancelDeviceAuth(c.req.param('id'));
  return session
    ? c.json({ success: true, data: session })
    : c.json({ success: false, error: { code: 'NOT_FOUND', message: 'Device login session not found' } }, 404);
});
