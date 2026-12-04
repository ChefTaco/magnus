/** Argument parsing for the `magnus-server` CLI (no dependencies, strict). */
export type CliCommand = 'start' | 'check' | 'migrate' | 'migrations' | 'verify-migrations' | 'verify-initialization' | 'backup' | 'prune-backups' | 'restore' | 'upgrade' | 'rollback' | 'agents' | 'ardent' | 'node-auth' | 'env-schema' | 'help' | 'version';

export interface CliOptions {
  command: CliCommand;
  envFiles: string[];
  /** `start`: apply pending migrations before listening. */
  migrate: boolean;
  /** `env-schema`, `check` and `migrations`: output format. */
  format: 'json' | 'table';
  /** Whether --format was given (the default differs per command). */
  formatGiven: boolean;
  /** `backup`: label in the dump file name. */
  label?: string;
  /** `restore`: the dump to restore. */
  file?: string;
  /** `restore`: do not ask for confirmation. */
  yes: boolean;
  /** `prune-backups`: list what would be deleted, delete nothing. */
  dryRun: boolean;
  /** `upgrade`, `rollback`, `agents`, `ardent` and `node-auth`: arguments passed through unparsed. */
  passthrough: string[];
}

export class UsageError extends Error {}

export const USAGE = `Usage: magnus-server [command] [options]

Commands:
  start         Start the API server (default)
  check         Validate configuration and reach PostgreSQL and Redis; list enabled integrations
  migrate       Apply pending migrations (prisma migrate deploy) and base data
  verify-migrations Verify exact completed migration checksums without applying changes
  verify-initialization Verify migrations and committed base initialization without changes
  migrations    Show applied and pending migrations with their impact notes
  backup        Dump PostgreSQL (pg_dump -Fc) into MAGNUS_BACKUP_DIR and print the restore command
  prune-backups Delete dumps in MAGNUS_BACKUP_DIR beyond MAGNUS_BACKUP_KEEP / MAGNUS_BACKUP_KEEP_DAYS (--dry-run lists them)
  restore FILE  Replace the database with a dump (stop the server first; asks unless --yes)
  upgrade       Upgrade a \`magnus init\` project (runs \`magnus upgrade\`; see --help there)
  rollback      Switch a \`magnus init\` project back to the previous version
  agents        Agent fleet commands: \`agents upgrade [--to X.Y.Z] [--nodes a,b] [--allow-major] [--dry-run]\`, \`agents doctor [--nodes a,b]\`
  ardent        Ardent profiles: \`ardent hivemem adopt NODE PROFILE --agent ID --workspace ID --expires-at TIME [--dry-run]\` renews an existing HiveMem identity, \`ardent hivemem recover NODE PROFILE --expires-at TIME\` restarts a stopped one; \`ardent hivemem operator\` prints Magnus's HiveMem operator string
  node-auth     Server signing key: \`node-auth server-key [status|stage|promote|retire] [--force] [--grace-hours N]\`
  env-schema    Print the documented environment variables
  help          Show this help
  version       Print the version

Options:
  --env-file <path>   Load variables from an env file (repeatable; existing variables win)
  --migrate           start: apply pending migrations before listening (MAGNUS_AUTO_MIGRATE adds a backup and lock)
  --format <fmt>      env-schema (default json), check and migrations (default table): json or table
  --label <text>      backup: label in the dump file name
  --yes               restore: do not ask for confirmation
  --dry-run           prune-backups: list the dumps that would be deleted; delete nothing
  -h, --help          Show this help
  -v, --version       Print the version
`;

const COMMANDS = new Set<CliCommand>(['start', 'check', 'migrate', 'migrations', 'verify-migrations', 'verify-initialization', 'backup', 'prune-backups', 'restore', 'upgrade', 'rollback', 'agents', 'ardent', 'node-auth', 'env-schema', 'help', 'version']);
/** Commands whose remaining arguments belong to another tool. */
const PASSTHROUGH = new Set<CliCommand>(['upgrade', 'rollback', 'agents', 'ardent', 'node-auth']);

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { command: 'start', envFiles: [], migrate: false, format: 'json', formatGiven: false, passthrough: [], yes: false, dryRun: false };
  let commandSeen = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const value = (flag: string): string => {
      const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined;
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} requires a value`);
      index++;
      return next;
    };
    if (commandSeen && PASSTHROUGH.has(options.command) && arg !== '--env-file' && !arg.startsWith('--env-file=')) {
      options.passthrough.push(arg);
      continue;
    }
    if (arg === '-h' || arg === '--help') options.command = 'help';
    else if (arg === '-v' || arg === '--version') options.command = 'version';
    else if (arg === '--env-file' || arg.startsWith('--env-file=')) options.envFiles.push(value('--env-file'));
    else if (arg === '--migrate') options.migrate = true;
    else if (arg === '--format' || arg.startsWith('--format=')) {
      const format = value('--format');
      if (format !== 'json' && format !== 'table') throw new UsageError(`unknown format "${format}" (use json or table)`);
      options.format = format;
      options.formatGiven = true;
    } else if (arg === '--label' || arg.startsWith('--label=')) options.label = value('--label');
    else if (arg === '--yes') options.yes = true;
    else if (arg === '--dry-run' && options.command === 'prune-backups') options.dryRun = true;
    else if (arg.startsWith('-')) throw new UsageError(`unknown option ${arg}`);
    else if (commandSeen && options.command === 'restore' && options.file === undefined) options.file = arg;
    else if (!commandSeen && COMMANDS.has(arg as CliCommand)) {
      if (options.command !== 'help' && options.command !== 'version') options.command = arg as CliCommand;
      commandSeen = true;
    } else throw new UsageError(`unknown command "${arg}"`);
  }
  if (options.command === 'restore' && !options.file) throw new UsageError('restore needs the dump file');
  return options;
}
