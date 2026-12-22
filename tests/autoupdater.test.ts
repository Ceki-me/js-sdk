/**
 * ceki-autoupdater: SDK package update gate + provider image lifecycle.
 *
 * Key invariants:
 * - no update while the SDK daemon holds live sessions, or a provider has
 *   active rentals (or they cannot be verified) — a rental is never killed;
 * - 3 attempts per digest, then the digest is skipped until the tag moves;
 * - a container that does not come up online within the wait window is
 *   rolled back to the previous image, and the failure is reported once per
 *   attempt (or only on exhaustion, when configured);
 * - SDK install failures are retried next tick and never notify.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';

// Never write to the real ~/.ceki/autoupdater.log from unit tests.
beforeAll(() => {
  process.env.CEKI_AUTOUPDATER_LOG = path.join(os.tmpdir(), `ceki-autoupdater-test-${process.pid}.log`);
  process.env.CEKI_AUTOUPDATER_STATE = path.join(os.tmpdir(), `ceki-autoupdater-state-${process.pid}.json`);
});
import * as fs from 'node:fs';
import {
  FORCE_UPDATE_AFTER_MS,
  MAX_ATTEMPTS_PER_DIGEST,
  busyAgeMs,
  forceUpdateEnabled,
  isNewer,
  noteBusy,
  parseImageRef,
  remoteDigest,
  tick,
  updateProviderImage,
  waitHealthy,
  type ProviderUpdateDeps,
} from '../src/autoupdater.js';
import type { ProviderSpec } from '../src/provider.js';

function spec(overrides: Partial<ProviderSpec> = {}): ProviderSpec {
  return {
    name: 'provider-40640',
    token: 'tok',
    schedule: 40640,
    flavor: 'chromium',
    image: 'iwedmak/provider:latest',
    runImage: 'iwedmak/provider:latest',
    source: 'auto',
    env: {},
    daemon: true,
    container: 'ceki-provider-provider-40640',
    createdAt: '2026-12-17T00:00:00Z',
    currentDigest: 'sha256:old',
    ...overrides,
  };
}

/** Fake docker runner: pull ok, inspect running=true, rm ok, run echoes ok. */
function fakeDocker(): { calls: string[][]; runner: never } {
  const calls: string[][] = [];
  const runner = (async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'pull') return { code: 0, stdout: 'ok', stderr: '' };
    if (args[0] === 'inspect') return { code: 0, stdout: 'true', stderr: '' };
    if (args[0] === 'rm') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'run') return { code: 0, stdout: 'cid', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  }) as never;
  return { calls, runner };
}

const noSleep = async () => {};

describe('autoupdater: version compare', () => {
  it('detects newer semver', () => {
    expect(isNewer('1.29.0', '1.28.3')).toBe(true);
    expect(isNewer('1.28.4', '1.28.3')).toBe(true);
    expect(isNewer('1.28.3', '1.28.3')).toBe(false);
    expect(isNewer('1.28.2', '1.28.3')).toBe(false);
    expect(isNewer(null, '1.28.3')).toBe(false);
    expect(isNewer('garbage', '1.28.3')).toBe(false);
  });
});

describe('autoupdater: image refs and remote digest', () => {
  it('parses hub and ghcr refs', () => {
    expect(parseImageRef('iwedmak/provider:latest')).toEqual({ registry: 'hub', name: 'iwedmak/provider', tag: 'latest' });
    expect(parseImageRef('ghcr.io/ceki-me/docker-browser:latest')).toEqual({ registry: 'ghcr', name: 'ceki-me/docker-browser', tag: 'latest' });
  });

  it('reads the Hub tag digest', async () => {
    const fetcher = (async () => ({ ok: true, json: async () => ({ digest: 'sha256:abc' }) })) as never;
    expect(await remoteDigest('iwedmak/provider:latest', fetcher)).toBe('sha256:abc');
  });

  it('reads the GHCR digest from the response header', async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      if (calls === 1) return { ok: true, json: async () => ({ token: 't' }) };
      return { ok: true, headers: new Headers({ 'docker-content-digest': 'sha256:ghcr' }) , json: async () => ({}) };
    }) as never;
    expect(await remoteDigest('ghcr.io/ceki-me/docker-browser:latest', fetcher)).toBe('sha256:ghcr');
  });
});

describe('autoupdater: provider image update', () => {
  const remote = 'sha256:new';
  const depsBase = (over: Partial<ProviderUpdateDeps> = {}): ProviderUpdateDeps => {
    const { runner } = fakeDocker();
    return {
      runner,
      fetcher: (async () => ({ ok: true, json: async () => ({ digest: remote }) })) as never,
      probe: { activeSessions: async () => 0, online: async () => true },
      waitSec: 1,
      sleep: noSleep,
      ...over,
    };
  };

  it('does nothing when digest is unchanged', async () => {
    const s = spec({ currentDigest: remote });
    const r = await updateProviderImage(s, depsBase());
    expect(r.action).toBe('skip');
  });

  it('defers when provider has active rentals', async () => {
    const s = spec();
    const deps = depsBase({ probe: { activeSessions: async () => 2, online: async () => true } });
    const r = await updateProviderImage(s, deps);
    expect(r.action).toBe('deferred_busy');
    expect(s.currentDigest).toBe('sha256:old');
    expect(s.lastAttempt?.result).toBe('deferred_busy');
  });

  it('defers when active sessions cannot be verified', async () => {
    const s = spec();
    const deps = depsBase({ probe: { activeSessions: async () => null, online: async () => true } });
    const r = await updateProviderImage(s, deps);
    expect(r.action).toBe('deferred_busy');
    expect(s.currentDigest).toBe('sha256:old');
  });

  it('recreates and updates digest when healthy', async () => {
    const s = spec();
    const r = await updateProviderImage(s, depsBase());
    expect(r.action).toBe('updated');
    expect(s.currentDigest).toBe(remote);
    expect(s.lastAttempt?.result).toBe('ok');
  });

  it('rolls back and records failure when new container is not healthy', async () => {
    const s = spec();
    const notify = vi.fn(async () => {});
    const deps = depsBase({ probe: { activeSessions: async () => 0, online: async () => false }, notify });
    const r = await updateProviderImage(s, deps);
    expect(r.action).toBe('rolled_back');
    expect(s.currentDigest).toBe('sha256:old');
    expect(s.lastAttempt?.result).toBe('rolled_back');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toMatchObject({ toDigest: remote, attempt: 1 });
  });

  it('stops trying a digest after 3 failed attempts', async () => {
    const s = spec();
    const deps = depsBase({ probe: { activeSessions: async () => 0, online: async () => false } });
    for (let i = 0; i < MAX_ATTEMPTS_PER_DIGEST; i++) {
      const r = await updateProviderImage(s, deps);
      expect(r.action).toBe('rolled_back');
    }
    expect(s.failedDigests).toContain(remote);
    const r4 = await updateProviderImage(s, deps);
    expect(r4.action).toBe('skip');
  });

  it('notifies only on exhaustion when configured', async () => {
    const s = spec();
    const notify = vi.fn(async () => {});
    const deps = depsBase({ probe: { activeSessions: async () => 0, online: async () => false }, notify, notifyOnlyOnExhausted: true });
    await updateProviderImage(s, deps);
    await updateProviderImage(s, deps);
    expect(notify).not.toHaveBeenCalled();
    await updateProviderImage(s, deps);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('autoupdater: waitHealthy', () => {
  it('returns true once running+online', async () => {
    let n = 0;
    const runner = (async () => ({ code: 0, stdout: 'true', stderr: '' })) as never;
    const probe = { activeSessions: async () => 0, online: async () => ++n >= 2 };
    const ok = await waitHealthy(spec(), probe, { waitSec: 5, runner, sleep: noSleep });
    expect(ok).toBe(true);
  });

  it('returns false when never online', async () => {
    const runner = (async () => ({ code: 0, stdout: 'true', stderr: '' })) as never;
    const probe = { activeSessions: async () => 0, online: async () => false };
    const ok = await waitHealthy(spec(), probe, { waitSec: 0.01, runner, sleep: noSleep });
    expect(ok).toBe(false);
  });
});

describe('autoupdater: tick', () => {
  it('updates the SDK package when newer and daemon idle, then restarts it', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const restartDaemon = vi.fn(async () => true);
    const report = await tick({
      installed: () => '1.28.3',
      latestSdk: async () => '1.29.0',
      daemonSessions: async () => 0,
      installSdk,
      restartDaemon,
      skipProviders: true,
    });
    expect(installSdk).toHaveBeenCalledWith('1.29.0');
    expect(restartDaemon).toHaveBeenCalled();
    expect(report.sdk?.ok).toBe(true);
  });

  it('defers the SDK update while daemon sessions are live', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const report = await tick({
      installed: () => '1.28.3',
      latestSdk: async () => '1.29.0',
      daemonSessions: async () => 2,
      installSdk,
      restartDaemon: async () => true,
      skipProviders: true,
    });
    expect(installSdk).not.toHaveBeenCalled();
    expect(report.sdk?.ok).toBe(false);
    expect(report.sdk?.detail).toContain('busy');
  });

  it('does not restart daemon or install when already up to date', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const report = await tick({
      installed: () => '1.28.3',
      latestSdk: async () => '1.28.3',
      daemonSessions: async () => 0,
      installSdk,
      restartDaemon: async () => true,
      skipProviders: true,
    });
    expect(installSdk).not.toHaveBeenCalled();
    expect(report.sdk?.detail).toContain('up to date');
  });

  it('retries sdk install silently when it fails (no notify path)', async () => {
    const report = await tick({
      installed: () => '1.28.3',
      latestSdk: async () => '1.29.0',
      daemonSessions: async () => 0,
      installSdk: async () => ({ ok: false, error: 'EACCES' }),
      restartDaemon: async () => true,
      skipProviders: true,
    });
    expect(report.sdk?.ok).toBe(false);
    expect(report.sdk?.detail).toContain('retry next tick');
  });
});

describe('autoupdater: force update after long busy', () => {
  it('force-updates a busy daemon after FORCE_UPDATE_AFTER_MS', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const restartDaemon = vi.fn(async () => true);
    const state = { busySince: new Date(1000).toISOString(), busyVersion: '1.29.3' };
    const now = () => 1000 + FORCE_UPDATE_AFTER_MS + 1;
    const report = await tick({
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.3',
      daemonSessions: async () => 2,
      installSdk,
      restartDaemon,
      skipProviders: true,
      now,
      readState: () => state,
      writeState: () => {},
      forceEnabled: () => true,
    });
    expect(installSdk).toHaveBeenCalledWith('1.29.3');
    expect(restartDaemon).toHaveBeenCalled();
    expect(report.sdk?.ok).toBe(true);
  });

  it('keeps deferring while the busy window is under FORCE_UPDATE_AFTER_MS', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const state = { busySince: new Date(1000).toISOString(), busyVersion: '1.29.3' };
    const report = await tick({
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.3',
      daemonSessions: async () => 2,
      installSdk,
      restartDaemon: async () => true,
      skipProviders: true,
      now: () => 1000 + FORCE_UPDATE_AFTER_MS - 1,
      readState: () => state,
      writeState: () => {},
      forceEnabled: () => true,
    });
    expect(installSdk).not.toHaveBeenCalled();
    expect(report.sdk?.detail).toContain('busy');
  });

  it('does not force when disabled via env flag', async () => {
    const installSdk = vi.fn(async () => ({ ok: true }));
    const state = { busySince: new Date(1000).toISOString(), busyVersion: '1.29.3' };
    const report = await tick({
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.3',
      daemonSessions: async () => 2,
      installSdk,
      restartDaemon: async () => true,
      skipProviders: true,
      now: () => 1000 + FORCE_UPDATE_AFTER_MS + 1,
      readState: () => state,
      writeState: () => {},
      forceEnabled: () => false,
    });
    expect(installSdk).not.toHaveBeenCalled();
    expect(report.sdk?.detail).toContain('busy');
  });

  it('records busySince on the first busy tick and reuses it on subsequent ones', async () => {
    const writes: unknown[] = [];
    let current: { busySince?: string | null; busyVersion?: string | null } = {};
    const common = {
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.3',
      daemonSessions: async () => 1,
      installSdk: async () => ({ ok: true }),
      restartDaemon: async () => true,
      skipProviders: true,
      forceEnabled: () => true,
      readState: () => current,
      writeState: (s: typeof current) => { current = s; writes.push(s); },
    };
    await tick({ ...common, now: () => 1000 });
    expect(writes).toHaveLength(1);
    expect(current.busySince).toBe(new Date(1000).toISOString());
    await tick({ ...common, now: () => 999999 });
    expect(writes).toHaveLength(1);
    expect(current.busySince).toBe(new Date(1000).toISOString());
  });

  it('restarts the busy window when a newer version appears', async () => {
    const state = { busySince: new Date(1000).toISOString(), busyVersion: '1.29.3' };
    const writes: unknown[] = [];
    const installSdk = vi.fn(async () => ({ ok: true }));
    const report = await tick({
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.4',
      daemonSessions: async () => 1,
      installSdk,
      restartDaemon: async () => true,
      skipProviders: true,
      now: () => 1000 + FORCE_UPDATE_AFTER_MS + 1,
      readState: () => state,
      writeState: (s) => { writes.push(s); },
      forceEnabled: () => true,
    });
    expect(installSdk).not.toHaveBeenCalled();
    expect(writes[0]).toMatchObject({ busyVersion: '1.29.4' });
  });

  it('clears busy state once the update is applied', async () => {
    const state = { busySince: new Date(1000).toISOString(), busyVersion: '1.29.3' };
    const writes: unknown[] = [];
    await tick({
      installed: () => '1.29.2',
      latestSdk: async () => '1.29.3',
      daemonSessions: async () => 0,
      installSdk: async () => ({ ok: true }),
      restartDaemon: async () => true,
      skipProviders: true,
      readState: () => state,
      writeState: (s) => { writes.push(s); },
      forceEnabled: () => true,
    });
    expect(writes).toEqual([{}]);
  });

  it('forceUpdateEnabled is on by default and off with the env flag', () => {
    expect(forceUpdateEnabled({})).toBe(true);
    expect(forceUpdateEnabled({ CEKI_AUTOUPDATER_NO_FORCE: '1' })).toBe(false);
    expect(forceUpdateEnabled({ CEKI_AUTOUPDATER_NO_FORCE: '' })).toBe(true);
  });

  it('noteBusy / busyAgeMs helpers', () => {
    const first = noteBusy({ busySince: null, busyVersion: null }, '1.29.3', 5000);
    expect(first).toEqual({ busySince: new Date(5000).toISOString(), busyVersion: '1.29.3' });
    expect(noteBusy(first, '1.29.3', 9000)).toEqual(first);
    expect(busyAgeMs(first, 5000 + 60000)).toBe(60000);
  });
});
