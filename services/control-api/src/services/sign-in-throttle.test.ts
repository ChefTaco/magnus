import { describe, expect, it } from 'vitest';
import { createSignInThrottle } from './sign-in-throttle.js';

const ACCOUNT = 'admin@example.com';
const HOME = '192.0.2.10';

function throttle(overrides: Parameters<typeof createSignInThrottle>[0] = {}) {
  const clock = { at: 1_000_000 };
  return { clock, limiter: createSignInThrottle({ now: () => clock.at, ...overrides }) };
}

describe('sign-in throttle', () => {
  it('counts failures only: any number of correct sign-ins is never refused', () => {
    const { limiter } = throttle();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      expect(limiter.begin(ACCOUNT, HOME)).toEqual({ delayMs: 0 });
      limiter.finish(ACCOUNT, HOME, true);
    }
  });

  it('refuses an address after its fifth failure for one account, until the window passes', () => {
    const { limiter, clock } = throttle();
    for (let attempt = 0; attempt < 4; attempt += 1) expect(limiter.finish(ACCOUNT, HOME, false)).toBeNull();
    expect(limiter.begin(ACCOUNT, HOME).retryAfterSeconds).toBeUndefined();
    expect(limiter.finish(ACCOUNT, HOME, false)).toBe('account-address');
    expect(limiter.begin(ACCOUNT, HOME)).toMatchObject({ refusedBy: 'account-address', retryAfterSeconds: 900 });
    // The same address may still try another account.
    expect(limiter.begin('viewer@example.com', HOME).retryAfterSeconds).toBeUndefined();
    clock.at += 15 * 60_000 + 1;
    expect(limiter.begin(ACCOUNT, HOME)).toEqual({ delayMs: 0 });
  });

  it('never refuses a correct password because other addresses failed: it only adds a bounded delay', () => {
    const { limiter } = throttle();
    for (let attacker = 0; attacker < 400; attacker += 1) {
      const address = `198.51.100.${attacker % 250}`;
      if (limiter.begin(ACCOUNT, address).retryAfterSeconds === undefined) limiter.finish(ACCOUNT, address, false);
    }
    const attempt = limiter.begin('Admin@Example.com ', HOME);
    expect(attempt.retryAfterSeconds).toBeUndefined();
    expect(attempt.refusedBy).toBeUndefined();
    expect(attempt.delayMs).toBe(2_000);
    limiter.finish(ACCOUNT, HOME, true);
    expect(limiter.begin(ACCOUNT, HOME).retryAfterSeconds).toBeUndefined();
  });

  it('adds no delay for the first few failures and grows it step by step', () => {
    const { limiter } = throttle();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      limiter.finish(ACCOUNT, `198.51.100.${attempt}`, false);
      delays.push(limiter.begin(ACCOUNT, HOME).delayMs);
    }
    expect(delays).toEqual([0, 0, 0, 0, 0, 250, 500, 750, 1_000]);
  });

  it('refuses an address that keeps failing across many accounts', () => {
    const { limiter } = throttle();
    let filled: string | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) filled = limiter.finish(`user-${attempt}@example.com`, HOME, false);
    expect(filled).toBe('address');
    expect(limiter.begin('someone-new@example.com', HOME)).toMatchObject({ refusedBy: 'address' });
    expect(limiter.begin('someone-new@example.com', '192.0.2.11').retryAfterSeconds).toBeUndefined();
  });

  it('a correct sign-in clears the count of its own address only', () => {
    const { limiter } = throttle();
    for (let attempt = 0; attempt < 4; attempt += 1) limiter.finish(ACCOUNT, HOME, false);
    for (let attempt = 0; attempt < 5; attempt += 1) limiter.finish(ACCOUNT, '198.51.100.7', false);
    limiter.finish(ACCOUNT, HOME, true);
    for (let attempt = 0; attempt < 4; attempt += 1) limiter.finish(ACCOUNT, HOME, false);
    expect(limiter.begin(ACCOUNT, HOME).retryAfterSeconds).toBeUndefined();
    expect(limiter.begin(ACCOUNT, '198.51.100.7').refusedBy).toBe('account-address');
  });

  it('counts one IPv6 /64 as one client', () => {
    const { limiter } = throttle();
    for (let attempt = 0; attempt < 5; attempt += 1) limiter.finish(ACCOUNT, `2001:db8:1:2::${attempt + 1}`, false);
    expect(limiter.begin(ACCOUNT, '2001:db8:1:2:ffff::9').refusedBy).toBe('account-address');
    expect(limiter.begin(ACCOUNT, '2001:db8:1:3::1').retryAfterSeconds).toBeUndefined();
  });

  it('does not refuse every caller when the client address is unknown', () => {
    const { limiter } = throttle();
    for (let attempt = 0; attempt < 60; attempt += 1) limiter.finish(`user-${attempt}@example.com`, '', false);
    expect(limiter.begin('someone-new@example.com', '').retryAfterSeconds).toBeUndefined();
  });

  it('keeps its memory bounded', () => {
    const { limiter } = throttle({ maxKeys: 30 });
    for (let attempt = 0; attempt < 500; attempt += 1) limiter.finish(`user-${attempt}@example.com`, `198.51.100.${attempt % 250}`, false);
    expect(limiter.begin(ACCOUNT, HOME)).toEqual({ delayMs: 0 });
  });
});
