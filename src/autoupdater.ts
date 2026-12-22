/**
 * ceki-autoupdater — in-SDK background updater.
 *
 * Two independent duties on every tick (default 15 min):
 *   1. The SDK package itself: compare the installed version with the
 *      registry (`registry.npmjs.org/@ceki/sdk/latest`); when newer and the
 *      SDK daemon holds no live sessions — install it (IPv4-forced npm) and
 *      restart the daemon. Failures are retried on the next tick, silently.
 *   2. Docker provider images from `~/.ceki/providers.json`: compare the
 *      tag's remote digest with the digest the container is running; when
 *      it moved — check the provider has no active rentals (backend
 *      `/api/browser/sessions`, status 50/200), pull, recreate with the
 *      stored env file and flags, wait up to 300 s for "running + online"
 *      (`/api/browser/me`), and roll back on failure. Three attempts per
 *      digest; after that the digest is skipped until the tag moves on.
 *
 * Installed with the SDK: `ceki autoupdater install` (systemd unit, or
 * best-effort spawn when systemd is unavailable). Removed by
 * `ceki autoupdater uninstall`, or self-removed when the package is gone.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import {
  DEFAULT_IMAGE,
  FALLBACK_IMAGE,
  buildRunArgs,
  containerRunning,
  execCapture,
  loadRegistry,
  saveRegistry,
  type ProviderSpec,
} from './provider.js';
import { cekiHome } from './state.js';
import { sameContour } from './daemon.js';

export const DEFAULT_INTERVAL_SEC = 900; // 15 min
export const UPDATE_WAIT_SEC = 300;
export const MAX_ATTEMPTS_PER_DIGEST = 3;
/** Force the SDK update after the daemon has been busy this long (ms). */
export const FORCE_UPDATE_AFTER_MS = 6 * 60 * 60 * 1000; // 6 h
/** Env kill-switch: any non-empty value disables the force path. */
export const FORCE_UPDATE_ENV = 'CEKI_AUTOUPDATER_NO_FORCE';
export const UNIT_NAME = 'ceki-autoupdater.service';
export const UNIT_PATH = `/etc/systemd/system/${UNIT_NAME}`;

/**
 * Systemd unit for the current contour.
 *
 * Prod (`~/.ceki`, API `api.ceki.me`) keeps the base name; any other
 * `CEKI_HOME` gets its own unit (`ceki-autoupdater-<hash>.service`) so a dev
 * autoupdater never fights the prod one over the same unit or the same SDK
 * package. The hash is derived from the home path — stable across restarts.
 */
export function unitNameFor(home: string = cekiHome()): string {
  const base = path.join(os.homedir(), '.ceki');
  if (path.resolve(home) === path.resolve(base)) return UNIT_NAME;
  let h = 0;
  for (let i = 0; i < home.length; i++) h = ((h * 31) + home.charCodeAt(i)) >>> 0;
  return `ceki-autoupdater-${h.toString(16).padStart(8, '0')}.service`;
}

export function unitPathFor(home: string = cekiHome()): string {
  return `/etc/systemd/system/${unitNameFor(home)}`;
}

const NPM_REGISTRY = 'https://registry.npmjs.org/@ceki/sdk/latest';
const PYPI_REGISTRY = 'https://pypi.org/pypi/ceki-sdk/json';

export interface UpdateResult {
  ok: boolean;
  detail: string;
}

export interface TickReport {
  sdk: UpdateResult | null;
  providers: Array<{ name: string; action: string; detail?: string }>;
}

/**
 * `busySince` — ISO timestamp of the first tick that saw a pending SDK update
 * blocked by live daemon sessions. Cleared once the update is applied or the
 * daemon is idle. Persisted so the 6 h window survives updater restarts.
 */
interface AutoupdaterState {
  busySince?: string | null;
  busyVersion?: string | null;
}

export function statePath(): string {
  return process.env.CEKI_AUTOUPDATER_STATE
    ?? path.join(cekiHome(), 'autoupdater-state.json');
}

export function readState(): AutoupdaterState {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), 'utf-8')) as AutoupdaterState;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function writeState(state: AutoupdaterState): void {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(state), 'utf-8');
  } catch { /* best-effort */ }
}

/** Team-wide default: force after FORCE_UPDATE_AFTER_MS; `CEKI_AUTOUPDATER_NO_FORCE` opts out. */
export function forceUpdateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[FORCE_UPDATE_ENV];
  return v === undefined || v.trim() === '';
}

export interface ForceState {
  busySince: string | null;
  busyVersion: string | null;
}

/**
 * Record a busy tick and return how long the update has been blocked.
 * Resets when the candidate version changes (a new release starts its own
 * 6 h window) or when an idle/up-to-date tick clears it elsewhere.
 */
export function noteBusy(
  prev: ForceState,
  version: string,
  now: number = Date.now(),
): ForceState {
  if (prev.busyVersion === version && prev.busySince) return prev;
  return { busySince: new Date(now).toISOString(), busyVersion: version };
}

export function busyAgeMs(state: ForceState, now: number = Date.now()): number {
  if (!state.busySince) return 0;
  const t = Date.parse(state.busySince);
  return Number.isNaN(t) ? 0 : Math.max(0, now - t);
}

export function logPath(): string {
  return process.env.CEKI_AUTOUPDATER_LOG
    ?? path.join(cekiHome(), 'autoupdater.log');
}

export function logLine(msg: string): void {
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
  } catch { /* best-effort */ }
}

/** Current installed @ceki/sdk version (this package's own manifest). */
export function installedVersion(): string {
  try {
    const pkg = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkg, 'utf-8')) as { version?: string };
    return String(parsed.version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

/** Latest published @ceki/sdk version, or null when unreachable. */
export async function latestNpmVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const resp = await fetcher(NPM_REGISTRY, { headers: { Accept: 'application/json' } });
    if (!resp.ok) return null;
    const data = await resp.json() as { version?: string };
    return data.version ?? null;
  } catch {
    return null;
  }
}

/** Latest published ceki-sdk version on PyPI, or null. */
export async function latestPypiVersion(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const resp = await fetcher(PYPI_REGISTRY, { headers: { Accept: 'application/json' } });
    if (!resp.ok) return null;
    const data = await resp.json() as { info?: { version?: string } };
    return data.info?.version ?? null;
  } catch {
    return null;
  }
}

export function isNewer(latest: string | null, current: string): boolean {
  if (!latest || latest === 'unknown' || latest === current) return false;
  // simple semver compare (major.minor.patch); anything unparseable counts as not newer
  const a = latest.split('-')[0].split('.').map((n) => Number.parseInt(n, 10));
  const b = current.split('-')[0].split('.').map((n) => Number.parseInt(n, 10));
  if (a.some((n) => Number.isNaN(n)) || b.some((n) => Number.isNaN(n))) return false;
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
  }
  return false;
}

/** Count of live sessions in the SDK daemon; null when daemon not running. */
export async function daemonSessionCount(fetcher: typeof fetch = fetch): Promise<number | null> {
  try {
    const port = Number.parseInt(process.env.CEKI_DAEMON_PORT ?? '18777', 10);
    const resp = await fetcher(`http://127.0.0.1:${port}/health`);
    if (!resp.ok) return null;
    const data = await resp.json() as { ok?: boolean; sessions?: number; api_url?: string };
    if (data.ok !== true) return null;
    // A daemon of another contour is not ours to count or disturb.
    if (!sameContour({ ok: true, api_url: data.api_url })) return null;
    return typeof data.sessions === 'number' ? data.sessions : null;
  } catch {
    return null;
  }
}

/** Install npm package (IPv4-forced), returns exit code + stderr tail. */
export async function installNpmPackage(version: string, runner: typeof execCapture = execCapture): Promise<{ ok: boolean; error?: string }> {
  const r = await runner('npm', ['i', '-g', `@ceki/sdk@${version}`, '--no-audit', '--no-fund'], {
    timeoutMs: 300_000,
    env: { ...process.env, NODE_OPTIONS: '--dns-result-order=ipv4first' },
  });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || r.stdout).trim().split('\n').slice(-1)[0] ?? 'npm failed' };
  }
  return { ok: true };
}

/** Restart the SDK daemon (if present) so it loads the new build. */
export async function restartSdkDaemon(runner: typeof execCapture = execCapture): Promise<boolean> {
  // Restart the daemon using THIS CLI (same node + same script), never the
  // `ceki` found on PATH: in a dev contour PATH's ceki is the prod install
  // and `daemon restart` would hit the prod daemon.
  const r = await runner(process.execPath, [process.argv[1], 'daemon', 'restart'], { timeoutMs: 30_000 });
  return r.code === 0;
}

// ── provider image updates ────────────────────────────────────────────────

/** Parse an image ref into registry/name:tag. */
export function parseImageRef(ref: string): { registry: 'hub' | 'ghcr' | 'other'; name: string; tag: string } {
  if (ref.startsWith('ghcr.io/')) {
    const rest = ref.slice('ghcr.io/'.length);
    const i = rest.lastIndexOf(':');
    return { registry: 'ghcr', name: rest.slice(0, i), tag: rest.slice(i + 1) };
  }
  const withoutRegistry = ref.includes('/') && ref.split('/')[0].includes('.') ? ref.slice(ref.indexOf('/') + 1) : ref;
  const i = withoutRegistry.lastIndexOf(':');
  return { registry: 'hub', name: withoutRegistry.slice(0, i), tag: withoutRegistry.slice(i + 1) };
}

/** Remote digest of the tag, via the registry API (no pull). */
export async function remoteDigest(image: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const { registry, name, tag } = parseImageRef(image);
  try {
    if (registry === 'ghcr') {
      const tokResp = await fetcher(`https://ghcr.io/token?scope=repository:${name}:pull&service=ghcr.io`);
      if (!tokResp.ok) return null;
      const tok = (await tokResp.json() as { token?: string }).token;
      if (!tok) return null;
      const resp = await fetcher(`https://ghcr.io/v2/${name}/manifests/${tag}`, {
        headers: {
          Authorization: `Bearer ${tok}`,
          Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
        },
      });
      const dig = resp.headers.get('docker-content-digest');
      if (!resp.ok || !dig) return null;
      return dig;
    }
    if (registry === 'hub') {
      if (image === DEFAULT_IMAGE || image === FALLBACK_IMAGE) {
        // The Hub tag API exposes the digest of the multi-arch index.
        const { name: hubName, tag: hubTag } = parseImageRef(image);
        const resp = await fetcher(`https://hub.docker.com/v2/repositories/${hubName}/tags/${hubTag}`);
        if (!resp.ok) return null;
        const data = await resp.json() as { digest?: string };
        return data.digest ?? null;
      }
      const resp = await fetcher(`https://hub.docker.com/v2/repositories/${name}/tags/${tag}`);
      if (!resp.ok) return null;
      const data = await resp.json() as { digest?: string };
      return data.digest ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ProviderHealthProbe {
  activeSessions(token: string, apiUrl: string): Promise<number | null>;
  online(token: string, apiUrl: string): Promise<boolean>;
}

const DEFAULT_API_URL = 'https://api.ceki.me';

/** Backend probe: active rentals for the token's schedule + online flag. */
export const defaultHealthProbe: ProviderHealthProbe = {
  async activeSessions(token: string, apiUrl: string): Promise<number | null> {
    try {
      const resp = await fetch(`${apiUrl}/api/browser/sessions?per_page=100`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      if (!resp.ok) return null;
      const data = await resp.json() as { data?: Array<{ status?: string }> };
      const rows = Array.isArray(data.data) ? data.data : [];
      return rows.filter((r) => r.status === 'active' || r.status === 'in_progress').length;
    } catch {
      return null;
    }
  },
  async online(token: string, apiUrl: string): Promise<boolean> {
    try {
      const resp = await fetch(`${apiUrl}/api/browser/me`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      if (!resp.ok) return false;
      const data = await resp.json() as { online?: boolean };
      return data.online === true;
    } catch {
      return false;
    }
  },
};

/** Wait until the container is running and the provider reports online. */
export async function waitHealthy(
  spec: ProviderSpec,
  probe: ProviderHealthProbe,
  opts: { waitSec?: number; runner?: typeof execCapture; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const waitSec = opts.waitSec ?? UPDATE_WAIT_SEC;
  const runner = opts.runner ?? execCapture;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + waitSec * 1000;
  while (Date.now() < deadline) {
    if (await containerRunning(spec.container, runner)) {
      const apiUrl = spec.apiUrl ?? DEFAULT_API_URL;
      if (await probe.online(spec.token, apiUrl)) return true;
    }
    await sleep(5000);
  }
  return false;
}

export interface ProviderUpdateDeps {
  runner?: typeof execCapture;
  fetcher?: typeof fetch;
  probe?: ProviderHealthProbe;
  waitSec?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Notification hook AFTER a rolled-back update (no-op by default). */
  notify?: (spec: ProviderSpec, info: { fromDigest: string; toDigest: string; attempt: number; error: string; startedAt: string; failedAfterS: number }) => Promise<void>;
  /**
   * Notify only after the last allowed attempt for a digest (attempts exhausted)?
   * Default false — notify on each failure.
   */
  notifyOnlyOnExhausted?: boolean;
}

/** One provider's image update attempt. Returns a short action label. */
export async function updateProviderImage(
  spec: ProviderSpec,
  deps: ProviderUpdateDeps = {},
): Promise<{ action: string; detail?: string }> {
  const runner = deps.runner ?? execCapture;
  const fetcher = deps.fetcher ?? fetch;
  const probe = deps.probe ?? defaultHealthProbe;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const apiUrl = spec.apiUrl ?? DEFAULT_API_URL;

  const remote = await remoteDigest(spec.image, fetcher);
  if (!remote) return { action: 'skip', detail: 'remote digest unavailable' };
  if (remote === spec.currentDigest) return { action: 'skip', detail: 'up to date' };
  const failed = spec.failedDigests ?? [];
  if (failed.includes(remote)) return { action: 'skip', detail: `digest ${remote.slice(0, 19)} already failed ${MAX_ATTEMPTS_PER_DIGEST}x` };

  // Running containers with active rentals are never recreated.
  if (await containerRunning(spec.container, runner)) {
    const active = await probe.activeSessions(spec.token, apiUrl);
    if (active === null) {
      // Cannot tell — assume busy; do not kill a live rental.
      spec.lastAttempt = { targetDigest: remote, startedAt: new Date().toISOString(), result: 'deferred_busy', error: 'sessions API unavailable' };
      return { action: 'deferred_busy', detail: 'cannot verify active sessions' };
    }
    if (active > 0) {
      spec.lastAttempt = { targetDigest: remote, startedAt: new Date().toISOString(), result: 'deferred_busy', error: `${active} active session(s)` };
      return { action: 'deferred_busy', detail: `${active} active session(s)` };
    }
  }

  const attempts = spec.attempts ?? {};
  const attempt = (attempts[remote] ?? 0) + 1;
  attempts[remote] = attempt;
  spec.attempts = attempts;

  const startedIso = new Date().toISOString();
  const startedMs = Date.now();
  const prevRunImage = spec.runImage;
  const prevDigest = spec.currentDigest;

  // Pull the candidate (hub -> ghcr fallback when the image is the default one).
  const pull = await runner('docker', ['pull', spec.image], { timeoutMs: 600_000 });
  if (pull.code !== 0) {
    (spec.failedDigests ??= []).push(remote);
    spec.lastAttempt = { targetDigest: remote, startedAt: startedIso, result: 'failed', error: 'docker pull failed' };
    await deps.notify?.(spec, { fromDigest: prevDigest ?? '', toDigest: remote, attempt, error: 'docker pull failed', startedAt: startedIso, failedAfterS: 0 });
    return { action: 'failed', detail: 'docker pull failed' };
  }

  // Recreate: new container from the same saved parameters.
  await runner('docker', ['rm', '-f', spec.container], { timeoutMs: 30_000 });
  const run = await runner('docker', buildRunArgs(spec), { timeoutMs: 60_000 });
  const healthy = run.code === 0 && await waitHealthy(spec, probe, { waitSec: deps.waitSec, runner, sleep });
  const failedAfterS = Math.round((Date.now() - startedMs) / 1000);

  if (healthy) {
    spec.prevImage = prevRunImage;
    spec.currentDigest = remote;
    spec.lastAttempt = { targetDigest: remote, startedAt: startedIso, result: 'ok' };
    // A digest that comes up clears its attempt history.
    delete attempts[remote];
    return { action: 'updated' };
  }

  const errText = run.code !== 0
    ? (run.stderr || run.stdout).trim().split('\n').slice(-1)[0] ?? 'docker run failed'
    : `not healthy within ${deps.waitSec ?? UPDATE_WAIT_SEC}s`;

  // Roll back to the previous image.
  await runner('docker', ['rm', '-f', spec.container], { timeoutMs: 30_000 });
  const rollbackSpec: ProviderSpec = { ...spec, runImage: prevRunImage };
  await runner('docker', buildRunArgs(rollbackSpec), { timeoutMs: 60_000 });

  spec.lastAttempt = { targetDigest: remote, startedAt: startedIso, result: 'rolled_back', error: errText };
  if (attempt >= MAX_ATTEMPTS_PER_DIGEST) {
    (spec.failedDigests ??= []).push(remote);
  }

  const shouldNotify = !deps.notifyOnlyOnExhausted || attempt >= MAX_ATTEMPTS_PER_DIGEST;
  if (shouldNotify) {
    await deps.notify?.(spec, {
      fromDigest: prevDigest ?? '', toDigest: remote, attempt, error: errText, startedAt: startedIso, failedAfterS,
    });
  }
  return { action: 'rolled_back', detail: errText };
}

// ── tick ──────────────────────────────────────────────────────────────────

export interface TickDeps {
  runner?: typeof execCapture;
  fetcher?: typeof fetch;
  probe?: ProviderHealthProbe;
  /** SDK updater overrides for tests. */
  installed?: () => string;
  latestSdk?: () => Promise<string | null>;
  daemonSessions?: () => Promise<number | null>;
  installSdk?: (v: string) => Promise<{ ok: boolean; error?: string }>;
  restartDaemon?: () => Promise<boolean>;
  /** Providers to iterate instead of the registry (tests). */
  providers?: ProviderSpec[];
  saveProviders?: (list: ProviderSpec[]) => void;
  providerDeps?: ProviderUpdateDeps;
  sleep?: (ms: number) => Promise<void>;
  /** Skip SDK package update (e.g. only providers). */
  skipSdk?: boolean;
  /** Skip providers. */
  skipProviders?: boolean;
  /** Clock/state overrides for tests. */
  now?: () => number;
  readState?: () => AutoupdaterState;
  writeState?: (state: AutoupdaterState) => void;
  forceEnabled?: () => boolean;
}

export async function tick(deps: TickDeps = {}): Promise<TickReport> {
  const report: TickReport = { sdk: null, providers: [] };
  const fetcher = deps.fetcher ?? fetch;

  if (!deps.skipSdk) {
    try {
      const current = (deps.installed ?? installedVersion)();
      const latest = await (deps.latestSdk ?? (() => latestNpmVersion(fetcher)))();
      const loadState = deps.readState ?? readState;
      const saveState = deps.writeState ?? writeState;
      if (isNewer(latest, current)) {
        const sessions = await (deps.daemonSessions ?? (() => daemonSessionCount(fetcher)))();
        const now = deps.now ?? (() => Date.now());
        const forceEnabled = deps.forceEnabled ?? (() => forceUpdateEnabled());
        const state = loadState();
        const force = state.busyVersion === latest && busyAgeMs(state as ForceState, now()) >= FORCE_UPDATE_AFTER_MS;
        // sessions === null means no daemon running — nothing to disturb.
        if (sessions === null || sessions === 0 || (force && forceEnabled())) {
          if (force && sessions !== null && sessions > 0) {
            logLine(`sdk force update ${current} -> ${latest}: daemon busy for ${Math.round(busyAgeMs(state as ForceState, now()) / 60000)} min with ${sessions} sessions`);
          }
          const inst = await (deps.installSdk ?? installNpmPackage)(latest as string);
          if (inst.ok) {
            await (deps.restartDaemon ?? restartSdkDaemon)();
            saveState({});
            report.sdk = { ok: true, detail: `${current} -> ${latest}` };
            logLine(`sdk updated ${current} -> ${latest}`);
          } else {
            report.sdk = { ok: false, detail: `install failed: ${inst.error ?? ''} (retry next tick)` };
            logLine(`sdk update failed: ${inst.error ?? ''}`);
          }
        } else {
          const next = noteBusy(state as ForceState, latest as string, now());
          if (next.busySince !== state.busySince) saveState(next);
          const ageMin = Math.round(busyAgeMs(next, now()) / 60000);
          report.sdk = { ok: false, detail: `daemon busy (${sessions} sessions) — retry next tick` };
          if (ageMin > 0) report.sdk.detail += ` [blocked ${ageMin} min]`;
        }
      } else {
        if (loadState().busySince !== undefined) saveState({});
        report.sdk = { ok: true, detail: `up to date (${current})` };
      }
    } catch (e) {
      report.sdk = { ok: false, detail: `sdk update error: ${e instanceof Error ? e.message : String(e)}` };
      logLine(`sdk update error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (!deps.skipProviders) {
    const list = deps.providers ?? loadRegistry();
    for (const spec of list) {
      try {
        const res = await updateProviderImage(spec, deps.providerDeps ?? { fetcher, runner: deps.runner, sleep: deps.sleep });
        report.providers.push({ name: spec.name, action: res.action, detail: res.detail });
        if (res.action !== 'skip' && res.action !== 'up to date') {
          logLine(`provider ${spec.name}: ${res.action}${res.detail ? ` — ${res.detail}` : ''}`);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        report.providers.push({ name: spec.name, action: 'error', detail: msg });
        logLine(`provider ${spec.name}: error — ${msg}`);
      }
    }
    if (deps.providers) {
      if (deps.saveProviders) deps.saveProviders(list);
    } else {
      saveRegistry(list); // persist per-provider mutations made in place
    }
  }

  return report;
}

// ── install / uninstall ───────────────────────────────────────────────────

export function systemdAvailable(): boolean {
  return fs.existsSync('/run/systemd/system');
}

/** The ExecStart line for the unit — this CLI, `autoupdater run`. */
/** Contour env lines for the unit: CEKI_HOME + port + API/relay URLs (when set). */
export function unitEnvLines(env: NodeJS.ProcessEnv = process.env, home: string = cekiHome()): string[] {
  const lines = [`Environment=CEKI_AUTOUPDATER=1`, `Environment=CEKI_HOME=${home}`];
  const port = env.CEKI_DAEMON_PORT ?? '18777';
  lines.push(`Environment=CEKI_DAEMON_PORT=${port}`);
  for (const key of ['CEKI_API_URL', 'CEKI_RELAY_URL', 'CEKI_CHAT_URL'] as const) {
    const v = env[key];
    if (v && v.trim()) lines.push(`Environment=${key}=${v.trim()}`);
  }
  return lines;
}

export function unitContent(
  nodePath: string,
  cliPath: string,
  intervalSec = DEFAULT_INTERVAL_SEC,
  home: string = cekiHome(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `[Unit]
Description=ceki SDK + provider image autoupdater
After=network-online.target

[Service]
Type=simple
ExecStart=${nodePath} ${cliPath} autoupdater run --interval ${intervalSec}
Restart=always
RestartSec=30
${unitEnvLines(env, home).join('\n')}

[Install]
WantedBy=multi-user.target
`;
}

export async function installService(opts: { intervalSec?: number; runner?: typeof execCapture; cliPath?: string } = {}): Promise<{ ok: boolean; detail: string }> {
  const runner = opts.runner ?? execCapture;
  const cliPath = opts.cliPath ?? process.argv[1];
  const content = unitContent(process.execPath, cliPath, opts.intervalSec ?? DEFAULT_INTERVAL_SEC);
  if (!systemdAvailable()) {
    return { ok: false, detail: 'systemd not available — run `ceki autoupdater run` under your own supervisor' };
  }
  const unitPath = unitPathFor();
  const unitName = unitNameFor();
  try {
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, content, 'utf-8');
  } catch (e) {
    return { ok: false, detail: `cannot write ${unitPath}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const reload = await runner('systemctl', ['daemon-reload'], { timeoutMs: 20_000 });
  if (reload.code !== 0) return { ok: false, detail: `systemctl daemon-reload: ${reload.stderr.trim()}` };
  const enable = await runner('systemctl', ['enable', '--now', unitName], { timeoutMs: 30_000 });
  if (enable.code !== 0) return { ok: false, detail: `systemctl enable: ${enable.stderr.trim()}` };
  return { ok: true, detail: `installed ${unitName}` };
}

export async function uninstallService(runner: typeof execCapture = execCapture): Promise<{ ok: boolean; detail: string }> {
  const unitPath = unitPathFor();
  const unitName = unitNameFor();
  if (systemdAvailable()) {
    await runner('systemctl', ['disable', '--now', unitName], { timeoutMs: 30_000 });
  }
  try { fs.rmSync(unitPath, { force: true }); } catch { /* ignore */ }
  await runner('systemctl', ['daemon-reload'], { timeoutMs: 20_000 });
  return { ok: true, detail: `removed ${unitName}` };
}

/** One loop iteration: tick + wait interval. Used by `autoupdater run`. */
export async function runLoop(opts: { intervalSec?: number; once?: boolean; deps?: TickDeps } = {}): Promise<void> {
  const interval = opts.intervalSec ?? DEFAULT_INTERVAL_SEC;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const report = await tick(opts.deps ?? {});
    logLine(`tick: sdk=${report.sdk?.detail ?? 'skipped'} providers=${JSON.stringify(report.providers)}`);
    if (opts.once) return;
    await new Promise<void>((r) => setTimeout(r, interval * 1000));
  }
}

/**
 * Ensure the autoupdater service exists (idempotent, silent).
 *
 * npm's postinstall is skipped in setups with `ignore-scripts=true`, and pip
 * runs no install hooks at all — so the first CLI run installs the service.
 * Returns true when the service is (now) in place.
 */
export async function lazyEnsureInstalled(runner: typeof execCapture = execCapture): Promise<boolean> {
  if (!systemdAvailable()) return false;
  const unitPath = unitPathFor();
  const unitName = unitNameFor();
  if (fs.existsSync(unitPath)) {
    // Unit exists: make sure it's enabled (a reinstall may have rewritten it).
    const active = await runner('systemctl', ['is-enabled', unitName], { timeoutMs: 10_000 });
    if (active.code === 0 && active.stdout.trim() === 'enabled') return true;
    const res = await installService({ runner });
    return res.ok;
  }
  const res = await installService({ runner });
  return res.ok;
}

/** Self-check: is the SDK package still installed? */
export function packageInstalled(): boolean {
  try {
    const pkg = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json');
    return fs.existsSync(pkg);
  } catch {
    return false;
  }
}

/** Default notification hook (best-effort POST, never throws). */
export async function notifyUser(
  spec: ProviderSpec,
  info: { fromDigest: string; toDigest: string; attempt: number; error: string; startedAt: string; failedAfterS: number },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const apiUrl = spec.apiUrl ?? DEFAULT_API_URL;
  const body = {
    type: 'provider_update_failed',
    schedule_id: spec.schedule,
    title: 'Автообновление браузера не удалось',
    message: `provider ${spec.name}: ${spec.image} → ${info.toDigest.slice(0, 19)} не поднялся за ${info.failedAfterS}s, откат`,
    occurred_at: new Date().toISOString(),
    data: {
      provider: spec.name,
      container: spec.container,
      image: spec.image,
      prev_image: `${spec.image}@${info.fromDigest}`,
      from_digest: info.fromDigest,
      to_digest: info.toDigest,
      attempt: info.attempt,
      attempts_for_digest: MAX_ATTEMPTS_PER_DIGEST,
      rolled_back: true,
      started_at: info.startedAt,
      failed_after_s: info.failedAfterS,
      error: info.error,
    },
  };
  try {
    const resp = await fetcher(`${apiUrl}/api/user/notification`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${spec.token}`,
        'Idempotency-Key': `${spec.name}-provider_update_failed-${info.toDigest}-${info.attempt}`,
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) logLine(`notify: HTTP ${resp.status} for ${spec.name} (ignored)`);
  } catch (e) {
    logLine(`notify: failed for ${spec.name}: ${e instanceof Error ? e.message : String(e)} (ignored)`);
  }
}

/** Tiny helper used by tests. */
export function _noop(): void { void execFile; }
