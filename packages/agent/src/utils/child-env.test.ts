import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { agentEnvCatalog } from '../env-catalog.js';
import { AGENT_SECRET_ENV_KEYS, childEnvironment, extraChildEnvNames } from './child-env.js';
import { armChildTimeout } from './child-timeout.js';

describe('child environment', () => {
  it('removes every agent credential and applies overrides', () => {
    const base = Object.fromEntries([...AGENT_SECRET_ENV_KEYS.map(key => [key, 'secret']), ['PATH', '/usr/bin']]);
    const env = childEnvironment({ HOME: '/home/x' }, base);
    for (const key of AGENT_SECRET_ENV_KEYS) expect(env[key]).toBeUndefined();
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/x' });
    expect(base['NODE_MANAGER_SECRET']).toBe('secret');
  });

  it('hands on only ordinary variables: nothing of the agent\'s configuration, and no credential it was never told about', () => {
    const ordinary = { PATH: '/usr/bin', HOME: '/root', LANG: 'C.UTF-8', LC_ALL: 'C', TZ: 'UTC', HTTPS_PROXY: 'http://proxy.example.com:3128', no_proxy: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/private-ca.pem', npm_config_cache: '/opt/magnus-agent/.npm', XDG_RUNTIME_DIR: '/run/user/0', NODE_OPTIONS: '--use-openssl-ca' };
    const unknown = { HIVEMEM_ADMIN_TOKEN: 'a', MAGNUS_API_SECRET: 'b', SOME_SERVICE_PASSWORD: 'c', AWS_SECRET_ACCESS_KEY: 'd', NOTIFY_SOCKET: '/run/systemd/notify',
      CONTROL_API_URL: 'https://magnus.example.com:4000', AGENT_INSTALL_DIR: '/opt/magnus-agent', TLS_KEY_PATH: '/opt/magnus-agent/tls/agent.key' };
    expect(childEnvironment({ DEBIAN_FRONTEND: 'noninteractive' }, { ...ordinary, ...unknown })).toEqual({ ...ordinary, DEBIAN_FRONTEND: 'noninteractive' });
  });

  it('inherits no setting of the agent\'s own catalogue, except the general NODE_ENV', () => {
    const inherited = agentEnvCatalog.map(entry => entry.name).filter(name => childEnvironment({}, { [name]: 'x' })[name] !== undefined);
    expect(inherited).toEqual(['NODE_ENV']);
  });

  it('lets an operator name more variables, by name or prefix, but never a credential of the agent', () => {
    const base = { MAGNUS_AGENT_CHILD_ENV_ALLOW: 'DOCKER_HOST, MYAPP_*, NODE_MANAGER_SECRET, HERMES_*, not a name, *', DOCKER_HOST: 'unix:///run/docker.sock',
      MYAPP_REGION: 'eu', MYAPP_MODE: 'batch', KUBECONFIG: '/root/.kube/config', NODE_MANAGER_SECRET: 'secret', HERMES_REGISTRY_TOKEN: 'secret', HERMES_USER: 'operator' };
    expect(extraChildEnvNames(base)).toEqual({ names: new Set(['DOCKER_HOST', 'NODE_MANAGER_SECRET']), prefixes: ['MYAPP_', 'HERMES_'] });
    expect(childEnvironment({}, base)).toEqual({ DOCKER_HOST: 'unix:///run/docker.sock', MYAPP_REGION: 'eu', MYAPP_MODE: 'batch', HERMES_USER: 'operator' });
  });

  it('gives a real child exactly that environment', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))'],
      { env: childEnvironment({}, { PATH: process.env['PATH'], NODE_MANAGER_SECRET: 'secret', HIVEMEM_ADMIN_TOKEN: 'secret', LANG: 'C' }) });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    await new Promise(resolve => child.on('close', resolve));
    expect(JSON.parse(output)).toEqual(['LANG', 'PATH']);
  });
});

describe('child timeout', () => {
  it('escalates to SIGKILL when SIGTERM is ignored', async () => {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)']);
    let timedOut = false;
    const disarm = armChildTimeout(child, 100, () => { timedOut = true; });
    const signal = await new Promise(resolve => child.on('close', (_code, sig) => resolve(sig)));
    disarm();
    expect(timedOut).toBe(true);
    expect(signal).toBe('SIGKILL');
  }, 15_000);
});
