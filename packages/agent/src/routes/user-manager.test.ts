import { afterEach, describe, expect, it, vi } from 'vitest';
import { userRoutes, userSystem } from './user-manager.js';

const post = (path: string, body: unknown) => userRoutes.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('user routes validation', () => {
  it('rejects passwords that would append chpasswd records', async () => {
    for (const password of ['x\nroot:owned', 'x\rroot:owned', 'x\0y'])
      expect((await post('/change-password', { username: 'bob', password })).status).toBe(400);
  });

  it('rejects shell metacharacters and privileged groups', async () => {
    for (const group of ['x; id', '$(id)', 'sudo', 'root', 'docker'])
      expect((await post('/provision', { username: 'bob', password: 'secret', group })).status).toBe(400);
  });
});

describe('change-password leaves root and system accounts alone', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('refuses root and every account with a uid below 1000, without setting anything', async () => {
    const uids: Record<string, number> = { root: 0, daemon: 1, postgres: 113, operator: 1000 };
    vi.spyOn(userSystem, 'uid').mockImplementation(username => uids[username] ?? null);
    const set = vi.spyOn(userSystem, 'setPassword').mockImplementation(() => undefined);
    for (const username of ['root', 'daemon', 'postgres']) {
      const response = await post('/change-password', { username, password: 'new-fixture-password' });
      expect(response.status, username).toBe(403);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('PROTECTED_ACCOUNT');
    }
    expect(set).not.toHaveBeenCalled();
    expect((await post('/change-password', { username: 'nobody-here', password: 'new-fixture-password' })).status).toBe(404);
    expect((await post('/change-password', { username: 'operator', password: 'new-fixture-password' })).status).toBe(200);
    expect(set).toHaveBeenCalledExactlyOnceWith('operator', 'new-fixture-password');
  });
});
