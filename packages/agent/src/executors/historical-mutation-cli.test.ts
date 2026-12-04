import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The offline controller loads /opt/magnus-agent/.env before it imports any agent module, because
 * those modules read the environment when they load: env.js fixes HOST_FQDN (falling back to the
 * short host name), and historical-mutation.js loads the reviewed historical records for that name
 * from MAGNUS_AGENT_REVIEWED_HISTORICAL_RECORDS. A static import of either ran first, so on a host
 * whose short name differs from its FQDN the controller refused with "Mutation barrier belongs to
 * another node" and ignored a records path set in .env.
 */
describe('historical mutation controller', () => {
  it('statically imports only Node built-ins and dotenv, so the installed .env loads first', () => {
    const source = readFileSync(new URL('./historical-mutation-cli.ts', import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map(match => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter(specifier => !specifier.startsWith('node:') && specifier !== 'dotenv')).toEqual([]);
    const envLoaded = source.indexOf("process.env[key] = value");
    for (const module of ['./historical-mutation.js', './mutation-barrier.js'])
      expect(source.indexOf(`await import('${module}')`)).toBeGreaterThan(envLoaded);
  });
});
