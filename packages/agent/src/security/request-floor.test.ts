import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeRequestFloor, resetRequestFloor, signedRequestAdmitted, startRequestFloor } from './request-floor.js';

describe('request floor across restarts', () => {
  let directory: string;
  const stored = () => JSON.parse(readFileSync(join(directory, 'node-auth-floor.json'), 'utf8')) as { clean: boolean; floor: number };
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'magnus-request-floor-')); resetRequestFloor(); });
  afterEach(() => { resetRequestFloor(); rmSync(directory, { recursive: true, force: true }); });

  it('admits everything until it is started (tests and command-line tools)', () => {
    expect(signedRequestAdmitted(1)).toBe(true);
  });

  it('after a clean stop, refuses what was signed up to the newest request the previous run accepted', () => {
    expect(startRequestFloor({ directory, now: 1_000_000 })).toBeNull();
    expect(stored()).toEqual({ version: 1, clean: false, floor: 0 });
    // The first run with this record has nothing earlier to refuse.
    expect(signedRequestAdmitted(990_000)).toBe(true);
    expect(signedRequestAdmitted(1_005_000)).toBe(true);
    expect(signedRequestAdmitted(1_002_000)).toBe(true);
    closeRequestFloor();
    expect(stored()).toEqual({ version: 1, clean: true, floor: 1_005_000 });

    expect(startRequestFloor({ directory, now: 1_010_000 })).toBeNull();
    expect(signedRequestAdmitted(1_002_000)).toBe(false);
    expect(signedRequestAdmitted(1_005_000)).toBe(false);
    expect(signedRequestAdmitted(1_005_001)).toBe(true);
    // A run that accepts nothing hands the same floor on.
    closeRequestFloor();
    expect(startRequestFloor({ directory, now: 1_020_000 })).toBeNull();
    closeRequestFloor();
    expect(stored().floor).toBe(1_005_001);
  });

  it('after a stop that was not clean, refuses what was signed before this start, on the Control API\'s clock', () => {
    startRequestFloor({ directory, now: 1_000_000 });
    signedRequestAdmitted(1_001_000);
    resetRequestFloor(); // the process died: nothing was recorded
    expect(stored().clean).toBe(false);
    expect(startRequestFloor({ directory, now: 2_000_000 })).toBeNull();
    expect(signedRequestAdmitted(1_999_999)).toBe(false);
    expect(signedRequestAdmitted(2_000_001)).toBe(true);
    // The Control API's clock is 30 s ahead of this agent's: its timestamps are judged on its clock.
    expect(signedRequestAdmitted(2_020_000, 30_000)).toBe(false);
    expect(signedRequestAdmitted(2_030_001, 30_000)).toBe(true);
    closeRequestFloor();
    expect(stored()).toEqual({ version: 1, clean: true, floor: 2_030_001 });
  });

  it('treats an unreadable record as a stop that was not clean', () => {
    writeFileSync(join(directory, 'node-auth-floor.json'), 'not json');
    expect(startRequestFloor({ directory, now: 5_000_000 })).toBeNull();
    expect(signedRequestAdmitted(4_999_000)).toBe(false);
    expect(signedRequestAdmitted(5_000_001)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('says so, and keeps accepting, when the record cannot be written', () => {
    chmodSync(directory, 0o500);
    try {
      expect(startRequestFloor({ directory, now: 1_000_000 })).toMatch(/could not be recorded/);
      expect(signedRequestAdmitted(1_000_001)).toBe(true);
      closeRequestFloor();
    } finally { chmodSync(directory, 0o700); }
  });
});
