/**
 * The environment of the processes the agent starts: commands, the Hermes, Codex and Ardent
 * CLIs, package managers. They get a fixed set of ordinary variables from the agent's own
 * environment and nothing else. The agent's environment holds its configuration and its
 * credentials (the node secret, signing keys, tokens of the services it talks to), and a child
 * shows its environment to every process of its (often lower-privileged) account through
 * /proc/<pid>/environ. An allowlist also covers the credential a later release adds, or an
 * operator puts into the agent's `.env`, without anyone having to remember to hide it.
 */

/** Agent credentials. Never inherited, whatever `MAGNUS_AGENT_CHILD_ENV_ALLOW` names. */
export const AGENT_SECRET_ENV_KEYS = [
  'NODE_MANAGER_SECRET',
  'NODE_MANAGER_SECRET_PREVIOUS',
  'RESULT_SIGNING_SECRET',
  'RESULT_SIGNING_PREVIOUS_SECRET',
  'COMMAND_RECONCILIATION_SECRET',
  'COMMAND_RECONCILIATION_SECRET_PREVIOUS',
  'COMMAND_RECONCILIATION_PREVIOUS_SECRET',
  'LOG_INGEST_TOKEN',
  'AGENT_DISCOVERY_SECRET',
  'HERMES_REGISTRY_TOKEN',
  // Usually carries the collector's Authorization header.
  'OTEL_EXPORTER_OTLP_HEADERS',
] as const;

/** Variables a child inherits when the agent has them. */
export const CHILD_ENV_NAMES: ReadonlySet<string> = new Set([
  // Identity, shell and locale.
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'HOSTNAME', 'PWD', 'MAIL',
  'TMPDIR', 'TEMP', 'TMP', 'EDITOR', 'VISUAL', 'PAGER',
  // How this host reaches the network, and which certificate authorities it trusts.
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'FTP_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'ftp_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO',
  // Node.js and package tooling.
  'NODE_OPTIONS', 'NODE_ENV', 'DEBIAN_FRONTEND',
  // The service context (not NOTIFY_SOCKET or the watchdog: a child must not speak for the unit).
  'DBUS_SESSION_BUS_ADDRESS', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID', 'container',
]);
/** Families of variables a child inherits: locale, the XDG directories and npm's configuration. */
export const CHILD_ENV_PREFIXES: readonly string[] = ['LC_', 'XDG_', 'npm_config_', 'NPM_CONFIG_'];

const SECRETS: ReadonlySet<string> = new Set(AGENT_SECRET_ENV_KEYS);

/**
 * More names from `MAGNUS_AGENT_CHILD_ENV_ALLOW`: a comma-separated list of variable names, each
 * optionally ending in `*` for a prefix (`DOCKER_HOST,KUBECONFIG,MYAPP_*`). Anything else in the
 * list is ignored.
 */
export function extraChildEnvNames(base: NodeJS.ProcessEnv = process.env): { names: Set<string>; prefixes: string[] } {
  const names = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of (base['MAGNUS_AGENT_CHILD_ENV_ALLOW'] ?? '').split(',').map(value => value.trim())) {
    if (/^[A-Za-z_][A-Za-z0-9_]*\*$/.test(entry)) prefixes.push(entry.slice(0, -1));
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) names.add(entry);
  }
  return { names, prefixes };
}

/** The allowed part of `base` (default: process.env), then `overrides` applied. */
export function childEnvironment(overrides: NodeJS.ProcessEnv = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra = extraChildEnvNames(base);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || SECRETS.has(key)) continue;
    if (CHILD_ENV_NAMES.has(key) || extra.names.has(key) || CHILD_ENV_PREFIXES.some(prefix => key.startsWith(prefix)) || extra.prefixes.some(prefix => key.startsWith(prefix)))
      env[key] = value;
  }
  return { ...env, ...overrides };
}
