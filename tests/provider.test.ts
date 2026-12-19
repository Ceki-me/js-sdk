/**
 * `ceki provider` — pull/resolve image and build the docker run argv.
 *
 * The registry of instances (`~/.ceki/providers.json`) must keep everything
 * needed to recreate a container after an image update: the env file path,
 * extra env overrides, proxy and daemon flags. These are pure-function tests
 * over the argv builder plus run/pull orchestration with a fake runner.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_IMAGE,
  FALLBACK_IMAGE,
  ProviderError,
  buildRunArgs,
  containerNameFor,
  defaultNameFor,
  imageCandidates,
  loadRegistry,
  pullImage,
  resolveEnvFile,
  resolveImage,
  resolveSource,
  resolveToken,
  saveRegistry,
  upsertProvider,
  removeProvider,
  type ProviderSpec,
} from '../src/provider.js';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ceki-provider-test-'));

beforeEach(() => {
  process.env.HOME = tmpHome;
  delete process.env.CEKI_PROVIDER_TOKEN;
  delete process.env.CEKI_PROVIDER_IMAGE;
  delete process.env.CEKI_PROVIDER_SOURCE;
});

afterEach(() => {
  try { fs.rmSync(path.join(tmpHome, '.ceki'), { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('provider: resolution helpers', () => {
  it('defaults to Docker Hub image and auto source', () => {
    expect(resolveSource({})).toBe('auto');
    expect(resolveImage({}, 'auto')).toBe(DEFAULT_IMAGE);
    expect(imageCandidates(DEFAULT_IMAGE, 'auto', true)).toEqual([DEFAULT_IMAGE, FALLBACK_IMAGE]);
  });

  it('explicit image is used as-is and not swapped for GHCR', () => {
    expect(resolveImage({ image: 'my/img:1' }, 'auto')).toBe('my/img:1');
    expect(imageCandidates('my/img:1', 'auto', true)).toEqual(['my/img:1']);
  });

  it('ghcr source picks the GHCR mirror of the default image', () => {
    expect(resolveImage({}, 'ghcr')).toBe(FALLBACK_IMAGE);
    expect(imageCandidates(DEFAULT_IMAGE, 'ghcr', true)).toEqual([FALLBACK_IMAGE]);
  });

  it('rejects an unknown source', () => {
    expect(() => resolveSource({ source: 'nope' as never })).toThrow(ProviderError);
  });

  it('token comes from --token or CEKI_PROVIDER_TOKEN, required', () => {
    expect(resolveToken({ token: 't1' })).toBe('t1');
    process.env.CEKI_PROVIDER_TOKEN = 't-env';
    expect(resolveToken({})).toBe('t-env');
    delete process.env.CEKI_PROVIDER_TOKEN;
    expect(() => resolveToken({})).toThrow(ProviderError);
  });

  it('env file must exist and is stored as an absolute path', () => {
    const f = path.join(tmpHome, 'p.env');
    fs.writeFileSync(f, 'KEY=V\n');
    expect(resolveEnvFile(f)).toBe(path.resolve(f));
    expect(() => resolveEnvFile(path.join(tmpHome, 'missing.env'))).toThrow(ProviderError);
  });

  it('container name and default name derive from schedule', () => {
    expect(defaultNameFor(40640)).toBe('provider-40640');
    expect(defaultNameFor(undefined)).toBe('provider');
    expect(containerNameFor('provider-40640')).toBe('ceki-provider-provider-40640');
  });
});

describe('provider: docker run argv', () => {
  const base: ProviderSpec = {
    name: 'provider-1',
    token: 'tok',
    schedule: 40640,
    flavor: 'chromium',
    image: DEFAULT_IMAGE,
    runImage: DEFAULT_IMAGE,
    source: 'auto',
    env: { FOO: 'bar' },
    envFile: '/abs/path/p.env',
    daemon: true,
    maxSessions: 3,
    daemonPort: 17890,
    cdpStart: 9223,
    displayStart: 151,
    proxy: 'http://u:p@h:3128',
    proxyBypass: '.ceki.me,.example.test',
    viewport: '1920x1080',
    persist: true,
    storageKey: 'billable_type:billable_id',
    container: 'ceki-provider-provider-1',
    createdAt: '2026-12-17T00:00:00Z',
  };

  it('always detached and restart unless-stopped', () => {
    const args = buildRunArgs(base);
    expect(args.slice(0, 2)).toEqual(['run', '-d']);
    expect(args).toContain('--restart');
    expect(args[args.indexOf('--restart') + 1]).toBe('unless-stopped');
  });

  it('passes daemon, proxy, schedule, env-file and extra env', () => {
    const args = buildRunArgs(base).join(' ');
    expect(args).toContain('CEKI_DAEMON=1');
    expect(args).toContain('CEKI_DAEMON_MAX_SESSIONS=3');
    expect(args).toContain('CEKI_DAEMON_PORT=17890');
    expect(args).toContain('CEKI_DAEMON_CDP_START=9223');
    expect(args).toContain('CEKI_DAEMON_DISPLAY_START=151');
    expect(args).toContain('CEKI_DAEMON_PERSIST=1');
    expect(args).toContain('CEKI_DAEMON_STORAGE_KEY=billable_type:billable_id');
    expect(args).toContain('CEKI_PROXY_URL=http://u:p@h:3128');
    expect(args).toContain('CEKI_PROXY_BYPASS_EXTRA=.ceki.me,.example.test');
    expect(args).toContain('CEKI_PROVIDER_SCHEDULE_ID=40640');
    expect(args).toContain('CEKI_PROVIDER_TOKEN=tok');
    expect(args).toContain('FOO=bar');
    expect(args).toContain('--env-file /abs/path/p.env');
    expect(args.trim().endsWith(DEFAULT_IMAGE)).toBe(true);
  });

  it('omits daemon envs when daemon=false and adds pseudo-yandex flavor', () => {
    const args = buildRunArgs({ ...base, daemon: false, flavor: 'pseudo-yandex' });
    expect(args).not.toContain('CEKI_DAEMON=1');
    expect(args).toContain('CEKI_DAEMON=0');
    expect(args.join(' ')).not.toContain('CEKI_DAEMON_MAX_SESSIONS');
    expect(args.join(' ')).not.toContain('CEKI_DAEMON_PORT');
    expect(args).toContain('CEKI_PROVIDER_BROWSER=pseudo-yandex');
  });

  it('defaults to daemon mode when the daemon flag is absent', () => {
    const { daemon: _drop, ...noFlag } = base;
    const args = buildRunArgs(noFlag as ProviderSpec);
    expect(args).toContain('CEKI_DAEMON=1');
  });
});

describe('provider: run CLI parsing', () => {
  it('daemon is the default; --app opts into app mode', async () => {
    const { parseProviderRunArgs } = await import('../src/provider-cli.js');
    expect(parseProviderRunArgs(['--token', 't']).daemon).toBe(true);
    expect(parseProviderRunArgs(['--token', 't', '--daemon']).daemon).toBe(true);
    expect(parseProviderRunArgs(['--token', 't', '--app']).daemon).toBe(false);
  });
});

describe('provider: pullImage fallback', () => {
  it('falls back to GHCR when Hub pull fails (auto source)', async () => {
    const calls: string[][] = [];
    const runner = (async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args[1] === DEFAULT_IMAGE) return { code: 1, stdout: '', stderr: 'denied' };
      return { code: 0, stdout: '', stderr: '' };
    }) as never;
    // Pre-check dockerAvailable — run a first successful `docker version`.
    const runner2 = (async (cmd: string, args: string[]) => {
      if (args[0] === 'version') return { code: 0, stdout: '27', stderr: '' };
      if (args[0] === 'pull' && args[1] === DEFAULT_IMAGE) return { code: 1, stdout: '', stderr: 'denied' };
      if (args[0] === 'pull' && args[1] === FALLBACK_IMAGE) return { code: 0, stdout: '', stderr: '' };
      if (args[0] === 'image') return { code: 0, stdout: `${FALLBACK_IMAGE}@sha256:abc`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    }) as never;
    const res = await pullImage(DEFAULT_IMAGE, 'auto', runner2);
    expect(res.image).toBe(FALLBACK_IMAGE);
    expect(res.digest).toBe('sha256:abc');
    void runner; void calls;
  });

  it('throws when every candidate fails', async () => {
    const runner = (async () => ({ code: 1, stdout: '', stderr: 'pull access denied' })) as never;
    await expect(pullImage(DEFAULT_IMAGE, 'hub', runner)).rejects.toThrow(ProviderError);
  });
});

describe('provider: registry persistence', () => {
  it('upsert/remove roundtrip writes ~/.ceki/providers.json', () => {
    const spec = { name: 'a', container: 'ceki-provider-a' } as ProviderSpec;
    saveRegistry([]);
    upsertProvider(spec);
    expect(loadRegistry().map((s) => s.name)).toEqual(['a']);
    upsertProvider({ ...spec, schedule: 1 });
    expect(loadRegistry()).toHaveLength(1);
    expect(loadRegistry()[0].schedule).toBe(1);
    expect(removeProvider('a')).toBe(true);
    expect(loadRegistry()).toEqual([]);
  });
});
