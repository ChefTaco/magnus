#!/usr/bin/env node
import { optional } from './utils/optional.js';
// magnus-server: npm and container entry point. Server modules read the
// environment when they are imported, so they load only after the env files
// named on the command line have been applied.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, USAGE, UsageError, type CliOptions } from './cli/args.js';
import { buildEnvSchemaDocument, renderEnvTable } from './cli/env-catalog.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Node reads NODE_EXTRA_CA_CERTS only at startup; an env file that sets it needs a fresh process. */
const STARTUP_EXTRA_CA = process.env['NODE_EXTRA_CA_CERTS'];
const MIGRATIONS_DIR = join(PACKAGE_ROOT, 'prisma', 'migrations');
const PRISMA_CONFIG = join(PACKAGE_ROOT, 'prisma.config.ts');

class FatalError extends Error {}
const fatal = (...lines: string[]): never => { throw new FatalError(lines.join('\n')); };

function loadEnvFiles(paths: readonly string[]): void {
  for (const path of paths) {
    const absolute = resolve(path);
    if (!existsSync(absolute)) fatal(`Configuration error: env file ${absolute} (--env-file) does not exist.`);
    try {
      process.loadEnvFile(absolute);
    } catch (error) {
      fatal(`Configuration error: cannot read env file ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // The server entry point loads MAGNUS_ENV_FILE itself; point it at the
  // first explicit file so it never falls back to a package-local .env.
  if (paths[0]) process.env['MAGNUS_ENV_FILE'] = resolve(paths[0]);
  dropEmptyValues();
}

/** Empty assignments (env files, Compose `${VAR:-}`) mean "unset". */
function dropEmptyValues(): void {
  for (const [key, value] of Object.entries(process.env)) if (value === '') delete process.env[key];
}

async function version(): Promise<string> {
  const { CONTROL_API_VERSION } = await import('./config/version.js');
  return CONTROL_API_VERSION;
}

/** Run `prisma migrate deploy` against the packaged schema and migrations. */
async function migrate(): Promise<void> {
  if (!process.env['DATABASE_URL'] && process.env['NODE_ENV'] === 'production')
    fatal('Configuration error: DATABASE_URL is required to run migrations in production.');
  const { prismaCliPath } = await import('./cli/migrations.js');
  let prismaCli: string;
  try {
    prismaCli = prismaCliPath();
  } catch {
    return fatal('Migration error: the prisma CLI package is not installed next to magnus-server.');
  }
  // MAGNUS_MIGRATE_DATABASE_URL: a direct connection for migrations when DATABASE_URL goes through a pooler.
  const migrateUrl = process.env['MAGNUS_MIGRATE_DATABASE_URL']?.trim();
  const code = await new Promise<number>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [prismaCli, 'migrate', 'deploy', '--config', PRISMA_CONFIG], {
      cwd: PACKAGE_ROOT, env: migrateUrl ? { ...process.env, DATABASE_URL: migrateUrl } : process.env, stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', exitCode => resolvePromise(exitCode ?? 1));
  });
  if (code !== 0) fatal(`Migration error: prisma migrate deploy exited with code ${code}.`);
  // Base rows (system actor, sentinel nodes, starter library); idempotent.
  const { getDb, disconnectDb } = await import('./db/client.js');
  const { seedDatabase } = await import('./db/seed.js');
  try {
    await seedDatabase(getDb(), () => undefined);
    console.log('  ✓ Base data present (system actor, sentinel nodes, library)');
  } finally {
    await disconnectDb();
  }
}

async function commandCheck(format: 'json' | 'table'): Promise<number> {
  const { listMissingSecrets } = await import('./utils/env.js');
  const { loadEnv } = await import('./config/env.js');
  const { featureFlags } = await import('./config/features.js');
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { checkDatabase, checkRedis, checkTls } = await import('./cli/preflight.js');
  type Result = { name: string; status: 'pass' | 'warn' | 'fail'; message: string };
  const results: Result[] = [];

  const missing = listMissingSecrets();
  results.push(missing.length === 0
    ? { name: 'secrets', status: 'pass', message: 'all required secrets are set' }
    : { name: 'secrets', status: 'fail', message: `missing or too short: ${missing.join('; ')}` });
  try {
    loadEnv();
    results.push({ name: 'environment', status: 'pass', message: 'schema validation passed' });
  } catch (error) {
    results.push({ name: 'environment', status: 'fail', message: (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 600) });
  }
  results.push(checkTls(process.env));
  let databaseUrl: string | null = null;
  try { databaseUrl = resolveDatabaseUrl(); } catch (error) {
    results.push({ name: 'database', status: 'fail', message: error instanceof Error ? error.message : String(error) });
  }
  if (databaseUrl) results.push(...await checkDatabase(databaseUrl, MIGRATIONS_DIR));
  results.push(await checkRedis(process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379'));
  const { checkForUpdate, updateResult } = await import('./services/update-check-service.js');
  const update = await checkForUpdate();
  results.push(updateResult(update));

  const features = featureFlags();
  const failures = results.filter(result => result.status === 'fail').length;
  if (format === 'json') {
    console.log(JSON.stringify({ version: await version(), ok: failures === 0, results, integrations: features, update }, null, 2));
    return failures === 0 ? 0 : 1;
  }
  const symbol = { pass: '✓', warn: '!', fail: '✗' } as const;
  console.log(`magnus-server ${await version()} configuration check`);
  for (const result of results) console.log(`  ${symbol[result.status]} ${result.name.padEnd(12)} ${result.message}`);

  const onOff = (value: boolean) => (value ? 'on' : 'off');
  console.log('Integrations:');
  console.log(`  Oathweave          ${onOff(features.oathweave)}`);
  console.log(`  Model router       ${onOff(features.router)}`);
  console.log(`  HiveMem            ${onOff(features.hivemem)}`);
  console.log(`  Security Fusion    ${features.securityFusion}${features.securityFusion === 'remote' && features.securityConsoleUrl ? ` (${features.securityConsoleUrl})` : ''}`);
  console.log(`  Hermes plugin API  ${onOff(features.pluginApi)}`);
  console.log(`  Hermes registry    ${onOff(features.hermesRegistry)}`);
  console.log(`  Resource leases    ${onOff(features.resourceLeases)}`);
  console.log(`  Agent discovery    ${onOff(features.agentDiscovery)}`);

  console.log(failures === 0 ? 'Result: OK' : `Result: ${failures} problem(s) found`);
  return failures === 0 ? 0 : 1;
}

/** Applied and pending migrations, with impact notes (`--format json` for tooling). */
async function commandVerifyMigrations(initialization = false): Promise<number> {
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { verifyCurrentMigrations } = await import('./cli/migrations.js');
  const pg = (await import('pg')).default;
  const client = new pg.Client({ connectionString: process.env['MAGNUS_MIGRATE_DATABASE_URL']?.trim() || resolveDatabaseUrl(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await verifyCurrentMigrations(client, MIGRATIONS_DIR);
    if (initialization) {
      const { verifyInitialization } = await import('./cli/verify-initialization.js');
      await verifyInitialization(client);
    }
    console.log(JSON.stringify({ ok: true, migrations: 'current', ...(initialization ? { initialization: 'complete' } : {}) }));
    return 0;
  } finally { await client.end().catch(() => undefined); }
}

async function commandMigrations(format: 'json' | 'table'): Promise<number> {
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { readMigrationState } = await import('./cli/migrations.js');
  const pg = (await import('pg')).default;
  const client = new pg.Client({ connectionString: resolveDatabaseUrl(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const state = await readMigrationState(client, MIGRATIONS_DIR);
    if (format === 'json') {
      const size = await client.query<{ bytes: string; version: string }>('SELECT pg_database_size(current_database())::text AS bytes, current_setting(\'server_version_num\') AS version')
        .then(result => result.rows[0]).catch(() => undefined);
      console.log(JSON.stringify({
        version: await version(), packaged: state.packaged, applied: [...state.applied].sort(), pending: state.pending, fresh: state.fresh,
        failed: state.failed, unknown: state.unknown,
        databaseBytes: size ? Number(size.bytes) : null, postgresMajor: size ? Math.floor(Number(size.version) / 10_000) : null,
      }, null, 2));
    } else {
      for (const name of state.packaged) {
        const pending = state.pending.find(migration => migration.name === name);
        console.log(`  ${pending ? '…' : '✓'} ${name}${pending ? ` (pending, ${pending.impact}${pending.note ? `: ${pending.note}` : ''})` : ''}`);
      }
      for (const migration of state.unknown) console.log(`  ? ${migration.name} (applied by a newer release; unknown to this version)`);
      for (const name of state.failed) console.log(`  ✗ ${name} (failed; see \`prisma migrate resolve\` or restore a dump)`);
      console.log(state.pending.length === 0 ? 'All migrations applied.' : `${state.pending.length} pending; run \`magnus-server migrate\`.`);
    }
    return 0;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** `pg_dump -Fc` into MAGNUS_BACKUP_DIR; prints JSON with the file and restore command. */
async function commandBackup(label: string | undefined): Promise<number> {
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { backupDatabase, backupKeep, backupKeepDays, backupPruneEnabled, managedRollbackDumps, readMigrationState } = await import('./cli/migrations.js');
  const { defaultBackupDir, migrateDatabaseUrl } = await import('./cli/auto-migrate.js');
  const { magnusHome } = await import('./utils/magnus-home.js');
  const pg = (await import('pg')).default;
  const databaseUrl = migrateDatabaseUrl(process.env, resolveDatabaseUrl());
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const state = await readMigrationState(client, MIGRATIONS_DIR).catch(() => null);
    const result = await backupDatabase({ databaseUrl, client, backupDir: defaultBackupDir(process.env, magnusHome()), label: label ?? `manual-${await version()}`, ...optional("pgDump", process.env['MAGNUS_PG_DUMP']), lastApplied: state?.lastApplied ?? null, keep: backupPruneEnabled() ? backupKeep() : 0, keepDays: backupKeepDays(), protect: managedRollbackDumps() });
    console.log(JSON.stringify(result));
    return 0;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Delete dumps beyond the retention (MAGNUS_BACKUP_KEEP, MAGNUS_BACKUP_KEEP_DAYS); prints JSON. */
async function commandPruneBackups(dryRun: boolean): Promise<number> {
  const { backupKeep, backupKeepDays, managedRollbackDumps, pruneBackups } = await import('./cli/migrations.js');
  const { defaultBackupDir } = await import('./cli/auto-migrate.js');
  const { magnusHome } = await import('./utils/magnus-home.js');
  const dir = defaultBackupDir(process.env, magnusHome());
  const keep = backupKeep();
  const keepDays = backupKeepDays();
  const removed = pruneBackups(dir, keep, { keepDays, dryRun, protect: managedRollbackDumps() });
  console.log(JSON.stringify({ dir, keep, keepDays, dryRun, [dryRun ? 'wouldRemove' : 'removed']: removed }));
  return 0;
}

/** Replace the database with a dump; refuses while this host's server is running. */
async function commandRestore(file: string, yes: boolean): Promise<number> {
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { pgRestoreFor, restoreDatabase } = await import('./cli/migrations.js');
  const { migrateDatabaseUrl } = await import('./cli/auto-migrate.js');
  const { runningServer } = await import('./utils/runtime-file.js');
  const running = runningServer();
  if (running) fatal(`The server (pid ${running.pid}, ${running.version}) is still running; stop it before restoring (for example: systemctl stop magnus-server, or docker compose stop magnus-server).`);
  const path = resolve(file);
  if (!yes) {
    if (!process.stdin.isTTY) fatal('Restoring replaces the whole database; pass --yes to confirm non-interactively.');
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Replace the database with ${path}? Changes made since the dump are lost [y/N] `).finally(() => rl.close());
    if (!/^y(es)?$/i.test(answer.trim())) return 1;
  }
  const pg = (await import('pg')).default;
  const databaseUrl = migrateDatabaseUrl(process.env, resolveDatabaseUrl());
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await restoreDatabase({ databaseUrl, file: path, client, pgRestore: pgRestoreFor(process.env['MAGNUS_PG_DUMP']), log: line => console.log(line) });
    console.log(`Restored ${path}. Start the server version that matches the dump.`);
    return 0;
  } catch (error) {
    return fatal(`Restore failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Warn at startup when a newer release migrated the database (best effort). */
async function warnSchemaAhead(): Promise<void> {
  try {
    const { resolveDatabaseUrl } = await import('./db/client.js');
    const { readMigrationState } = await import('./cli/migrations.js');
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: resolveDatabaseUrl(), connectionTimeoutMillis: 5_000 });
    await client.connect();
    try {
      const state = await readMigrationState(client, MIGRATIONS_DIR);
      if (state.unknown.length > 0) {
        console.warn(`[startup] warning: the database has ${state.unknown.length} migration(s) this version does not know (a newer release applied them): `
          + `${state.unknown.map(m => m.name).join(', ')}. If this version misbehaves, upgrade again or restore the dump taken before that upgrade.`);
      }
      if (state.failed.length > 0) console.warn(`[startup] warning: failed migration(s) ${state.failed.join(', ')}; run \`magnus-server migrations\`.`);
    } finally {
      await client.end().catch(() => undefined);
    }
  } catch { /* the server reports database problems itself */ }
}

/** `MAGNUS_AUTO_MIGRATE=true`: back up and migrate under an advisory lock before listening. */
async function startupAutoMigrate(): Promise<void> {
  const { upgradeSettings } = await import('./config/features.js');
  const settings = upgradeSettings();
  if (!settings.autoMigrate) return warnSchemaAhead();
  const { resolveDatabaseUrl } = await import('./db/client.js');
  const { autoMigrate, defaultBackupDir, migrateDatabaseUrl } = await import('./cli/auto-migrate.js');
  const { magnusHome } = await import('./utils/magnus-home.js');
  try {
    await autoMigrate({ databaseUrl: migrateDatabaseUrl(process.env, resolveDatabaseUrl()), migrationsDir: MIGRATIONS_DIR, backupDir: defaultBackupDir(process.env, magnusHome()), version: await version(), settings, ...optional("pgDump", process.env['MAGNUS_PG_DUMP']), migrate });
  } catch (error) {
    if (error instanceof FatalError) throw error;
    fatal(error instanceof Error ? error.message : String(error));
  }
}

/** Without --env-file the server reads its package-level .env; other commands that act as the server read it too. */
function loadPackageEnv(): void {
  const packageEnv = join(PACKAGE_ROOT, '.env');
  if (!process.env['MAGNUS_ENV_FILE'] && existsSync(packageEnv)) { process.loadEnvFile(packageEnv); dropEmptyValues(); }
}

async function commandStart(options: CliOptions): Promise<void> {
  // Apply the package-level .env here too so startup switches such as MAGNUS_AUTO_MIGRATE see the same values.
  loadPackageEnv();
  const { rehearsalEnabled } = await import('./config/rehearsal.js');
  if (rehearsalEnabled() && (options.migrate || process.env['MAGNUS_AUTO_MIGRATE'] === 'true')) fatal('Isolated rehearsal requires explicit migrations before startup; automatic migration must be disabled.');
  if (options.migrate) await migrate();
  else await startupAutoMigrate();
  await import('./index.js');
}

async function run(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  dropEmptyValues();
  switch (options.command) {
    case 'help':
      process.stdout.write(USAGE);
      return 0;
    case 'version':
      console.log(await version());
      return 0;
    case 'env-schema':
      if (options.format === 'table') process.stdout.write(renderEnvTable());
      else console.log(JSON.stringify(buildEnvSchemaDocument(), null, 2));
      return 0;
    case 'check':
      loadEnvFiles(options.envFiles);
      return commandCheck(options.formatGiven ? options.format : 'table');
    case 'verify-migrations':
      loadEnvFiles(options.envFiles);
      return commandVerifyMigrations();
    case 'verify-initialization':
      loadEnvFiles(options.envFiles);
      return commandVerifyMigrations(true);
    case 'migrations':
      loadEnvFiles(options.envFiles);
      return commandMigrations(options.formatGiven ? options.format : 'table');
    case 'backup':
      loadEnvFiles(options.envFiles);
      return commandBackup(options.label);
    case 'prune-backups':
      loadEnvFiles(options.envFiles);
      return commandPruneBackups(options.dryRun);
    case 'restore':
      loadEnvFiles(options.envFiles);
      return commandRestore(options.file!, options.yes);
    case 'upgrade':
    case 'rollback': {
      const { delegateToProject } = await import('./cli/upgrade.js');
      return delegateToProject(options.command, options.passthrough, PACKAGE_ROOT);
    }
    case 'agents':
    case 'ardent': {
      loadEnvFiles(options.envFiles);
      // The same settings as `start`, so this process signs agent requests with the server's own key
      // (MAGNUS_HOME / NODE_AUTH_SERVER_KEY_PATH); it never creates a key of its own.
      loadPackageEnv();
      // The command calls agents (and, for `ardent`, HiveMem) over TLS: trust the same extra CA as the service.
      if (process.env['NODE_EXTRA_CA_CERTS'] && process.env['NODE_EXTRA_CA_CERTS'] !== STARTUP_EXTRA_CA) {
        return new Promise<number>((resolvePromise, reject) => {
          const child = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: process.env });
          child.on('error', reject);
          child.on('close', code => resolvePromise(code ?? 1));
        });
      }
      if (options.command === 'ardent') {
        const { commandArdent } = await import('./cli/ardent.js');
        return commandArdent(options.passthrough);
      }
      const { commandAgents } = await import('./cli/agents.js');
      return commandAgents(options.passthrough);
    }
    case 'node-auth': {
      loadEnvFiles(options.envFiles);
      // The server's own settings, so this process edits the key file the server reads.
      loadPackageEnv();
      const { commandNodeAuth } = await import('./cli/node-auth.js');
      return commandNodeAuth(options.passthrough);
    }
    case 'migrate':
      loadEnvFiles(options.envFiles);
      await migrate();
      return 0;
    case 'start':
      loadEnvFiles(options.envFiles);
      await commandStart(options);
      return -1; // the server keeps the process alive
  }
}

run(process.argv.slice(2)).then(
  code => { if (code >= 0) process.exit(code); },
  (error: unknown) => {
    if (error instanceof UsageError) {
      console.error(`magnus-server: ${error.message}. Run \`magnus-server --help\` for usage.`);
      process.exit(2);
    }
    if (error instanceof FatalError) {
      console.error(error.message);
      process.exit(1);
    }
    console.error(`Startup error: ${error instanceof Error ? error.message : String(error)}`);
    if (process.env['MAGNUS_DEBUG']) console.error(error);
    process.exit(1);
  },
);
