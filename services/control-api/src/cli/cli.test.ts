import { describe, expect, it } from 'vitest';
import { parseArgs, USAGE, UsageError } from './args.js';
import { ENV_CATALOG, buildEnvSchemaDocument, renderEnvTable } from './env-catalog.js';
import { redactUrl } from './preflight.js';
import { RETIRED_ENV_VARIABLES } from '../config/env.js';

describe('magnus-server argument parsing', () => {
  it('defaults to start and collects repeated env files', () => {
    expect(parseArgs([])).toMatchObject({ command: 'start', envFiles: [], migrate: false });
    expect(parseArgs(['start', '--env-file', 'a.env', '--env-file=b.env', '--migrate']))
      .toMatchObject({ command: 'start', envFiles: ['a.env', 'b.env'], migrate: true });
  });

  it('parses check, migrate, env-schema formats and help flags', () => {
    expect(parseArgs(['check']).command).toBe('check');
    expect(parseArgs(['migrate', '--env-file', 'x']).command).toBe('migrate');
    expect(parseArgs(['restore', '/var/lib/magnus/backups/a.dump', '--env-file', 'x', '--yes'])).toMatchObject({
      command: 'restore', file: '/var/lib/magnus/backups/a.dump', envFiles: ['x'], yes: true,
    });
    expect(() => parseArgs(['restore'])).toThrow(UsageError);
    expect(parseArgs(['prune-backups', '--dry-run', '--env-file', 'x'])).toMatchObject({ command: 'prune-backups', dryRun: true, envFiles: ['x'] });
    expect(parseArgs(['prune-backups']).dryRun).toBe(false);
    expect(() => parseArgs(['check', '--dry-run'])).toThrow(UsageError);
    expect(parseArgs(['env-schema', '--format', 'table'])).toMatchObject({ command: 'env-schema', format: 'table' });
    expect(parseArgs(['check', '--help']).command).toBe('help');
    expect(parseArgs(['-v']).command).toBe('version');
  });

  it('passes upgrade, rollback and agents arguments through untouched', () => {
    expect(parseArgs(['upgrade', '--to', '1.1.0', '--dry-run', '--help'])).toMatchObject({ command: 'upgrade', passthrough: ['--to', '1.1.0', '--dry-run', '--help'] });
    expect(parseArgs(['agents', 'upgrade', '--nodes', 'a,b', '--env-file', 'x.env'])).toMatchObject({ command: 'agents', passthrough: ['upgrade', '--nodes', 'a,b'], envFiles: ['x.env'] });
    expect(parseArgs(['backup', '--label', 'before-test'])).toMatchObject({ command: 'backup', label: 'before-test' });
    expect(parseArgs(['check', '--format', 'json'])).toMatchObject({ command: 'check', format: 'json', formatGiven: true });
  });

  it('passes ardent arguments through, with its own --dry-run and --help', () => {
    expect(parseArgs(['ardent', 'hivemem', 'adopt', 'node-1', 'scribe', '--agent', 'ardent_scribe', '--dry-run', '--env-file', 'x.env', '--help']))
      .toMatchObject({ command: 'ardent', passthrough: ['hivemem', 'adopt', 'node-1', 'scribe', '--agent', 'ardent_scribe', '--dry-run', '--help'], envFiles: ['x.env'] });
    expect(USAGE).toContain('ardent hivemem adopt NODE PROFILE --agent ID --workspace ID --expires-at TIME');
  });

  it('names every agents upgrade summary flag in the top-level help', () => {
    const line = USAGE.split('\n').find(text => text.trimStart().startsWith('agents ')) ?? '';
    for (const flag of ['--to', '--nodes', '--allow-major', '--dry-run']) expect(line).toContain(flag);
  });

  it('rejects unknown commands, options and formats', () => {
    expect(() => parseArgs(['serve'])).toThrow(UsageError);
    expect(() => parseArgs(['--port', '1'])).toThrow(UsageError);
    expect(() => parseArgs(['env-schema', '--format', 'yaml'])).toThrow(UsageError);
    expect(() => parseArgs(['--env-file'])).toThrow(UsageError);
  });
});

describe('documented environment', () => {
  it('lists every required secret exactly once and marks secrets', () => {
    const names = ENV_CATALOG.map(variable => variable.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of ['API_SECRET', 'AUDIT_HMAC_SECRET',
      'LOG_INGEST_SIGNING_SECRET', 'CREDENTIAL_ROTATION_KEY', 'METRICS_TOKEN', 'WEBHOOK_ENCRYPTION_KEY']) {
      expect(ENV_CATALOG.find(variable => variable.name === name)).toMatchObject({ required: true, secret: true });
    }
    // 3.0.0: the shared node credentials are needed only by an explicit compat or warn mode.
    for (const name of ['NODE_MANAGER_SECRET', 'RESULT_SIGNING_SECRET'])
      expect(ENV_CATALOG.find(variable => variable.name === name)).toMatchObject({ required: false, secret: true, requiredWhen: 'NODE_AUTH_MODE=compat or warn' });
    expect(ENV_CATALOG.find(variable => variable.name === 'NODE_AUTH_MODE')?.default).toBe('enforce');
    expect(ENV_CATALOG.find(variable => variable.name === 'SECURITY_FUSION_MODE')?.default).toBe('off');
  });

  it('no longer lists the retired Security Fusion local-mode settings', () => {
    const names = new Set(buildEnvSchemaDocument().variables.map(variable => variable.name));
    for (const name of RETIRED_ENV_VARIABLES) expect(names.has(name)).toBe(false);
    expect(ENV_CATALOG.some(variable => variable.requiredWhen?.includes('SECURITY_FUSION_MODE=local'))).toBe(false);
    const mode = ENV_CATALOG.find(variable => variable.name === 'SECURITY_FUSION_MODE')?.description ?? '';
    expect(mode).toMatch(/local mode is retired/);
    expect(mode).not.toMatch(/local \(/);
  });

  it('renders JSON and a table', () => {
    const document = buildEnvSchemaDocument();
    expect(document.variables.length).toBe(ENV_CATALOG.length);
    expect(renderEnvTable().split('\n')[0]).toMatch(/^NAME\s+GROUP\s+REQUIRED\s+DEFAULT$/);
  });

  it('redacts passwords from connection URLs', () => {
    expect(redactUrl('postgresql://magnus:hunter2@db.example.com:5432/magnus')).toBe('postgresql://magnus:***@db.example.com:5432/magnus');
    expect(redactUrl('not a url')).toBe('<invalid URL>');
  });
});

describe('agents subcommand', async () => {
  const { parseAgentsArgs } = await import('./agents.js');
  it('parses upgrade options', () => {
    expect(parseAgentsArgs(['upgrade', '--to=1.1.1', '--nodes', 'node-1, node-2', '--dry-run'])).toEqual({ to: '1.1.1', nodes: ['node-1', 'node-2'], dryRun: true });
    expect(parseAgentsArgs([])).toBe('help');
    expect(() => parseAgentsArgs(['downgrade'])).toThrow(UsageError);
    expect(() => parseAgentsArgs(['upgrade', '--to'])).toThrow(UsageError);
  });
});

describe('ardent subcommand', async () => {
  const { ARDENT_USAGE, commandArdent, parseArdentArgs } = await import('./ardent.js');
  const { ArdentHiveMemAdoptRefused } = await import('../services/ardent-hivemem-adopt.js');
  const ARGS = ['hivemem', 'adopt', 'node-1', 'scribe', '--agent', 'ardent_scribe', '--workspace=default', '--expires-at', '2027-01-02T03:04:05Z'];
  const RESULT = { node: { id: 'node-id-1', name: 'node-1' }, profile: 'scribe', agentId: 'ardent_scribe', workspaceId: 'default',
    issuedAt: '2026-12-03T12:00:00.000Z', expiresAt: '2027-01-02T03:04:05.000Z', nextRenewalAt: '2026-12-18T07:32:02.500Z',
    operatorId: 'https://identity.example.com:magnus-fleet' as string | null, operator: 'Magnus signs in to HiveMem as the Oathweave client magnus-hivemem.' };

  it('parses adopt, with the options in any order and either spelling', () => {
    expect(parseArdentArgs(ARGS)).toEqual({ node: 'node-1', profile: 'scribe', agentId: 'ardent_scribe', workspaceId: 'default', expiresAt: '2027-01-02T03:04:05Z', dryRun: false });
    expect(parseArdentArgs(['hivemem', 'adopt', '--dry-run', '--issued-at=2026-12-01T00:00:00Z', '--expires-at=2026-12-31T00:00:00Z', '--workspace', 'default',
      'node-1', '--agent=ardent_scribe', 'scribe'])).toEqual({ node: 'node-1', profile: 'scribe', agentId: 'ardent_scribe', workspaceId: 'default',
      expiresAt: '2026-12-31T00:00:00Z', issuedAt: '2026-12-01T00:00:00Z', dryRun: true });
    expect(parseArdentArgs([])).toBe('help');
    expect(parseArdentArgs([...ARGS, '--help'])).toBe('help');
    expect(parseArdentArgs(['hivemem', 'operator'])).toBe('operator');
    expect(() => parseArdentArgs(['hivemem', 'operator', 'node-1'])).toThrow(UsageError);
  });

  it.each([
    ['another subcommand', ['hivemem', 'enroll', 'node-1', 'scribe']],
    ['a missing profile', ARGS.filter(arg => arg !== 'scribe')],
    ['an extra argument', [...ARGS, 'extra']],
    ['no agent', ARGS.filter(arg => arg !== '--agent' && arg !== 'ardent_scribe')],
    ['no workspace', ARGS.filter(arg => arg !== '--workspace=default')],
    ['no deadline', ARGS.slice(0, -2)],
    ['an option without its value', [...ARGS.slice(0, -1)]],
    ['an option given twice', [...ARGS, '--agent', 'ardent_other']],
    ['an unknown option', [...ARGS, '--force']],
  ])('refuses %s', (_name, args) => {
    expect(() => parseArdentArgs(args)).toThrow(UsageError);
  });

  it('prints what was recorded, how Magnus signs in to HiveMem, and that the assignment is not checked', async () => {
    const seen: unknown[] = [];
    const lines: string[] = [];
    const adopt = async (input: unknown) => { seen.push(input); return { outcome: 'adopted' as const, ...RESULT }; };
    expect(await commandArdent(ARGS, line => lines.push(line), adopt)).toBe(0);
    expect(seen).toEqual([{ node: 'node-1', profile: 'scribe', agentId: 'ardent_scribe', workspaceId: 'default', expiresAt: '2027-01-02T03:04:05Z', dryRun: false,
      actorId: 'system:magnus-server-cli' }]);
    const text = lines.join('\n');
    expect(text).toContain('Adopted profile scribe on node-1: HiveMem agent ardent_scribe in workspace default.');
    expect(text).toContain('next renewal        2026-12-18T07:32:02.500Z');
    expect(text).toContain('operator of record');
    expect(text).toContain('Magnus\'s operator string in HiveMem: https://identity.example.com:magnus-fleet');
    // The request the administrator sends, ready to paste.
    expect(lines.at(-1)).toBe('  {"action":"assign","agent_id":"ardent_scribe","operator":"https://identity.example.com:magnus-fleet","workspace_id":"default"}');
    expect(text).not.toContain('Oathweave client magnus-hivemem');

    // An older HiveMem does not say: the command explains where to look instead.
    lines.length = 0;
    expect(await commandArdent(ARGS, line => lines.push(line), async () => ({ outcome: 'adopted' as const, ...RESULT, operatorId: null }))).toBe(0);
    expect(lines.join('\n')).toContain('Oathweave client magnus-hivemem');
    expect(lines.join('\n')).not.toContain('"action":"assign"');

    lines.length = 0;
    expect(await commandArdent([...ARGS, '--dry-run'], line => lines.push(line), async () => ({ outcome: 'dry-run' as const, ...RESULT }))).toBe(0);
    expect(lines[0]).toBe('Dry run, nothing recorded. Would adopt profile scribe on node-1: HiveMem agent ardent_scribe in workspace default.');
    lines.length = 0;
    expect(await commandArdent(ARGS, line => lines.push(line), async () => ({ outcome: 'already-adopted' as const, ...RESULT }))).toBe(0);
    expect(lines[0]).toMatch(/^Already under renewal, nothing changed:/);
  });

  it('exits 1 with the reason and the remedy when the profile is refused, and 2 on a usage error', async () => {
    const lines: string[] = [];
    const refuse = async () => { throw new ArdentHiveMemAdoptRefused('IDENTITY_MISMATCH', 'Profile scribe on node-1 uses HiveMem agent ardent_other in workspace default, not ardent_scribe in default',
      'Adopt the identity the profile uses, or correct the profile first.'); };
    expect(await commandArdent(ARGS, line => lines.push(line), refuse)).toBe(1);
    expect(lines).toEqual(['magnus-server ardent: IDENTITY_MISMATCH: Profile scribe on node-1 uses HiveMem agent ardent_other in workspace default, not ardent_scribe in default',
      '  Adopt the identity the profile uses, or correct the profile first.', 'Nothing was recorded.']);
    lines.length = 0;
    expect(await commandArdent(['hivemem', 'adopt', 'node-1'], line => lines.push(line), refuse)).toBe(2);
    expect(lines[0]).toBe('magnus-server ardent: ardent hivemem adopt takes NODE and PROFILE');
    lines.length = 0;
    expect(await commandArdent(['--help'], line => lines.push(line))).toBe(0);
    expect(lines).toEqual([ARDENT_USAGE]);
    await expect(commandArdent(ARGS, () => undefined, async () => { throw new Error('database unavailable'); })).rejects.toThrow('database unavailable');
  });

  it('prints Magnus\'s operator string alone, or why it has none', async () => {
    const lines: string[] = [];
    const never = async () => { throw new Error('adopt must not run'); };
    expect(await commandArdent(['hivemem', 'operator'], line => lines.push(line), never, async () => 'https://identity.example.com:magnus-fleet')).toBe(0);
    expect(lines).toEqual(['https://identity.example.com:magnus-fleet']);
    lines.length = 0;
    expect(await commandArdent(['hivemem', 'operator'], line => lines.push(line), never, async () => {
      throw new ArdentHiveMemAdoptRefused('HIVEMEM_ASSIGNMENT_UNSUPPORTED', 'This HiveMem does not report an operator string (no credential_operator in v1/auth/me)', 'Upgrade HiveMem.');
    })).toBe(1);
    expect(lines).toEqual(['magnus-server ardent: HIVEMEM_ASSIGNMENT_UNSUPPORTED: This HiveMem does not report an operator string (no credential_operator in v1/auth/me)',
      '  Upgrade HiveMem.']);
  });
});

describe('project discovery for magnus-server upgrade', async () => {
  const { locateProject } = await import('./upgrade.js');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  it('finds magnus-project.json above the installed package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magnus-project-'));
    writeFileSync(join(dir, 'magnus-project.json'), '{}');
    const pkg = join(dir, 'versions', '1.1.0', 'node_modules', '@hivemagnus', 'magnus-server');
    mkdirSync(pkg, { recursive: true });
    expect(locateProject(pkg, {})).toBe(dir);
    expect(locateProject(tmpdir(), { MAGNUS_PROJECT_DIR: dir })).toBe(dir);
    expect(locateProject(join(tmpdir(), 'nowhere'), {})).toBeNull();
  });
});
