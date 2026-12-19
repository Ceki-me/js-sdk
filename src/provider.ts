/**
 * Provider management — run the official browser-provider image locally.
 *
 * A thin wrapper around the published provider image (`iwedmak/provider` on
 * Docker Hub, GHCR as fallback). The provider itself — Chromium + the Ceki
 * extension + the token handshake — lives in the public repo
 * `Ceki-me/docker-browser`; the SDK only pulls the image and runs it in
 * detached mode, keeping a registry of instances so the autoupdater can
 * later recreate them with the same env file and flags.
 *
 * State lives in `~/.ceki/providers.json` (mode 0600): each entry is one
 * running container plus everything needed to recreate it after an image
 * update — absolute path to the env file, extra `--env` overrides, proxy,
 * daemon flags.
 *
 * The provider runs in daemon mode (`CEKI_DAEMON=1`) by default. Pass
 * `--app` to run the classic single-browser app launcher (`CEKI_DAEMON=0`);
 * `--daemon` is still accepted as a no-op for backwards compatibility.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { cekiHome } from './state.js';

/** Docker Hub image (primary). */
export const DEFAULT_IMAGE = 'iwedmak/provider:latest';
/** GHCR copy of the same image (fallback when Hub is unavailable). */
export const FALLBACK_IMAGE = 'ghcr.io/ceki-me/docker-browser:latest';

export const PROVIDER_HELP = `ceki provider — run and manage local browser providers (Docker)

Usage:
  ceki provider run --token T [--name N] [--image REF] [--source auto|hub|ghcr|build]
                    [--build-dir DIR] [--env-file PATH] [--env K=V]...
                    [--proxy URL] [--proxy-bypass EXTRA]
                    [--app] [--max-sessions N] [--daemon-port N]
                    [--cdp-start N] [--display-start N] [--persist] [--storage-key K]
                    [--viewport WxH] [--relay-url URL] [--api-url URL] [--verbose]
  ceki provider ls [--json]
  ceki provider down <name|--all>
  ceki provider logs <name> [--tail N]
  ceki provider rm <name>
`;


export type ProviderSource = 'auto' | 'hub' | 'ghcr' | 'build';
export type ProviderFlavor = 'chromium' | 'pseudo-yandex';

export interface ProviderSpec {
  /** Logical name; container name is `ceki-provider-<name>`. */
  name: string;
  /** Provider extension token (never printed in `ls`). */
  token: string;
  schedule?: number;
  flavor: ProviderFlavor;
  /** Image reference as requested (e.g. iwedmak/provider:latest). */
  image: string;
  /** Image reference the container is actually running. */
  runImage: string;
  source: ProviderSource;
  /** Absolute path to the env file, re-used on every recreate. */
  envFile?: string;
  /** Extra env overrides given via `--env KEY=VALUE` (kept across updates). */
  env: Record<string, string>;
  /** Proxy for the rented browsers (CEKI_PROXY_URL). */
  proxy?: string;
  proxyBypass?: string;
  /** Daemon mode knobs (CEKI_DAEMON...). */
  daemon: boolean;
  maxSessions?: number;
  daemonPort?: number;
  cdpStart?: number;
  displayStart?: number;
  persist?: boolean;
  storageKey?: string;
  viewport?: string;
  relayUrl?: string;
  apiUrl?: string;
  verbose?: boolean;
  container: string;
  createdAt: string;
  /** Digest of the image the container is currently running, when known. */
  currentDigest?: string;
  /** Previous image ref kept for rollback. */
  prevImage?: string;
  /** Digests that failed to come up; not retried until the tag moves. */
  failedDigests?: string[];
  /** Attempt counters per target digest: { [digest]: number }. */
  attempts?: Record<string, number>;
  lastAttempt?: {
    targetDigest: string;
    startedAt: string;
    result: 'ok' | 'failed' | 'rolled_back' | 'deferred_busy';
    error?: string;
  };
}

export interface ProviderRunOptions {
  token?: string;
  name?: string;
  image?: string;
  source?: ProviderSource;
  buildDir?: string;
  envFile?: string;
  env?: Record<string, string>;
  proxy?: string;
  proxyBypass?: string;
  /** Daemon mode (default true). `--app` sets this to false. */
  daemon?: boolean;
  maxSessions?: number;
  daemonPort?: number;
  cdpStart?: number;
  displayStart?: number;
  persist?: boolean;
  storageKey?: string;
  viewport?: string;
  relayUrl?: string;
  apiUrl?: string;
  verbose?: boolean;
}

export class ProviderError extends Error {
  code: string;
  constructor(message: string, code = 'provider') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

export function registryPath(): string {
  return path.join(cekiHome(), 'providers.json');
}

export function loadRegistry(): ProviderSpec[] {
  try {
    const raw = fs.readFileSync(registryPath(), 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as ProviderSpec[];
    if (parsed && Array.isArray(parsed.providers)) return parsed.providers as ProviderSpec[];
    return [];
  } catch {
    return [];
  }
}

export function saveRegistry(entries: ProviderSpec[]): void {
  const p = registryPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ providers: entries }, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* best effort */ }
}

export function containerNameFor(name: string): string {
  return `ceki-provider-${name}`;
}

export function defaultNameFor(schedule?: number): string {
  return schedule ? `provider-${schedule}` : 'provider';
}

export function resolveSource(opts: ProviderRunOptions): ProviderSource {
  const env = (process.env.CEKI_PROVIDER_SOURCE ?? '').trim() as ProviderSource;
  const src = opts.source ?? (env || 'auto');
  if (!['auto', 'hub', 'ghcr', 'build'].includes(src)) {
    throw new ProviderError(`invalid --source: ${src} (expected auto|hub|ghcr|build)`, 'args');
  }
  return src;
}

export function resolveImage(opts: ProviderRunOptions, source: ProviderSource): string {
  if (opts.image) return opts.image;
  const envImg = (process.env.CEKI_PROVIDER_IMAGE ?? '').trim();
  if (envImg) return envImg;
  if (source === 'ghcr') return FALLBACK_IMAGE;
  return DEFAULT_IMAGE;
}

export function resolveToken(opts: ProviderRunOptions): string {
  const t = (opts.token ?? process.env.CEKI_PROVIDER_TOKEN ?? '').trim();
  if (!t) throw new ProviderError('Provider token is required: pass --token or set CEKI_PROVIDER_TOKEN', 'auth');
  return t;
}

/** Candidate image refs in pull order for the selected source. */
export function imageCandidates(image: string, source: ProviderSource, fallbackHost: boolean): string[] {
  if (source === 'auto') {
    const out = [image];
    if (image === DEFAULT_IMAGE) out.push(FALLBACK_IMAGE);
    return out;
  }
  if (source === 'hub') return [image];
  if (source === 'ghcr') return [fallbackHost && image === DEFAULT_IMAGE ? FALLBACK_IMAGE : image];
  return [image];
}

/** Run a command, capture stdout/stderr; never throws — returns exit code. */
export function execCapture(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeoutMs ?? 120_000, env: opts.env ?? process.env, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: number }).code === 'number' ? (error as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function dockerAvailable(): Promise<boolean> {
  const r = await execCapture('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
  return r.code === 0;
}

/** Pull the first runnable candidate; returns the image ref and its digest. */
export async function pullImage(
  image: string,
  source: ProviderSource,
  runner: typeof execCapture = execCapture,
): Promise<{ image: string; digest: string | null }> {
  if (!(await dockerAvailable())) {
    throw new ProviderError('Docker is required: install Docker or use a host that has it', 'docker');
  }
  const candidates = imageCandidates(image, source, true);
  const errors: string[] = [];
  for (const cand of candidates) {
    const pull = await runner('docker', ['pull', cand], { timeoutMs: 600_000 });
    if (pull.code !== 0) {
      errors.push(`${cand}: ${(pull.stderr || pull.stdout).trim().split('\n').slice(-1)[0] ?? 'pull failed'}`);
      continue;
    }
    const insp = await runner('docker', ['image', 'inspect', cand, '--format', '{{index .RepoDigests 0}}'], { timeoutMs: 15_000 });
    const repoDigest = insp.stdout.trim();
    const digest = repoDigest.includes('@') ? repoDigest.split('@')[1] : null;
    return { image: cand, digest };
  }
  throw new ProviderError(`failed to pull ${candidates.join(' or ')}: ${errors.join('; ')}`, 'pull');
}

/** Build the image from a local docker-browser checkout (dev workflow). */
export async function buildImage(
  buildDir: string,
  image: string,
  runner: typeof execCapture = execCapture,
): Promise<{ image: string; digest: string | null }> {
  const buildSh = path.join(buildDir, 'build.sh');
  if (!fs.existsSync(buildSh)) {
    throw new ProviderError(`${buildSh} not found — pass a docker-browser checkout directory`, 'build');
  }
  const r = await runner('bash', [buildSh], { timeoutMs: 1_200_000, env: { ...process.env, CEKI_IMAGE: image } });
  if (r.code !== 0) {
    throw new ProviderError(`build.sh failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-1)[0]}`, 'build');
  }
  const insp = await runner('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], { timeoutMs: 15_000 });
  const id = insp.stdout.trim();
  return { image, digest: id.startsWith('sha256:') ? id : null };
}

/** Build the `docker run -d` argv for a registry entry. */
export function buildRunArgs(spec: ProviderSpec): string[] {
  const args: string[] = ['run', '-d', '--name', spec.container, '--restart', 'unless-stopped'];
  // Daemon mode is the default; app mode is the opt-out. Always write the
  // flag explicitly: -e beats --env-file, so an env file carrying
  // CEKI_DAEMON=1 cannot override a deliberate --app run.
  const daemonMode = spec.daemon !== false;
  args.push('-e', daemonMode ? 'CEKI_DAEMON=1' : 'CEKI_DAEMON=0');
  if (daemonMode) {
    if (spec.maxSessions != null) args.push('-e', `CEKI_DAEMON_MAX_SESSIONS=${spec.maxSessions}`);
    if (spec.daemonPort != null) args.push('-e', `CEKI_DAEMON_PORT=${spec.daemonPort}`);
    if (spec.cdpStart != null) args.push('-e', `CEKI_DAEMON_CDP_START=${spec.cdpStart}`);
    if (spec.displayStart != null) args.push('-e', `CEKI_DAEMON_DISPLAY_START=${spec.displayStart}`);
    if (spec.persist) args.push('-e', 'CEKI_DAEMON_PERSIST=1');
    if (spec.storageKey) args.push('-e', `CEKI_DAEMON_STORAGE_KEY=${spec.storageKey}`);
  }
  if (spec.proxy) args.push('-e', `CEKI_PROXY_URL=${spec.proxy}`);
  if (spec.proxyBypass) args.push('-e', `CEKI_PROXY_BYPASS_EXTRA=${spec.proxyBypass}`);
  if (spec.viewport) args.push('-e', `CEKI_PROVIDER_VIEWPORT=${spec.viewport}`);
  if (spec.schedule != null) args.push('-e', `CEKI_PROVIDER_SCHEDULE_ID=${spec.schedule}`);
  if (spec.flavor === 'pseudo-yandex') args.push('-e', 'CEKI_PROVIDER_BROWSER=pseudo-yandex');
  if (spec.relayUrl) args.push('-e', `CEKI_WS_URL=${spec.relayUrl}`);
  if (spec.apiUrl) args.push('-e', `CEKI_API_URL=${spec.apiUrl}`);
  if (spec.verbose) args.push('-e', 'CEKI_PROVIDER_LOG_LEVEL=DEBUG');
  // Token via env-file is not possible (it comes from CLI/env), so pass it
  // explicitly; it is not stored in argv output anywhere user-facing.
  args.push('-e', `CEKI_PROVIDER_TOKEN=${spec.token}`);
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    args.push('-e', `${k}=${v}`);
  }
  if (spec.envFile) args.push('--env-file', spec.envFile);
  args.push(spec.runImage);
  return args;
}

/** Remove and recreate the container for a spec; returns exit code of run. */
export async function recreateContainer(
  spec: ProviderSpec,
  runner: typeof execCapture = execCapture,
): Promise<{ ok: boolean; error?: string }> {
  await runner('docker', ['rm', '-f', spec.container], { timeoutMs: 30_000 });
  const run = await runner('docker', buildRunArgs(spec), { timeoutMs: 60_000 });
  if (run.code !== 0) {
    return { ok: false, error: (run.stderr || run.stdout).trim().split('\n').slice(-1)[0] || 'docker run failed' };
  }
  return { ok: true };
}

export function findProvider(name: string): ProviderSpec | undefined {
  return loadRegistry().find((p) => p.name === name || p.container === name);
}

export function upsertProvider(spec: ProviderSpec): void {
  const list = loadRegistry().filter((p) => p.name !== spec.name);
  list.push(spec);
  saveRegistry(list);
}

export function removeProvider(name: string): boolean {
  const list = loadRegistry();
  const next = list.filter((p) => p.name !== name && p.container !== name);
  if (next.length === list.length) return false;
  saveRegistry(next);
  return true;
}

/** Validate an env-file exists and return its absolute path. */
export function resolveEnvFile(envFile: string | undefined): string | undefined {
  if (!envFile) return undefined;
  const abs = path.resolve(envFile);
  if (!fs.existsSync(abs)) throw new ProviderError(`env file not found: ${abs}`, 'args');
  return abs;
}

/** Start a provider in detached mode and record it in the registry. */
export async function runProvider(
  opts: ProviderRunOptions,
  runner: typeof execCapture = execCapture,
): Promise<ProviderSpec> {
  const token = resolveToken(opts);
  const source = resolveSource(opts);
  const image = resolveImage(opts, source);
  const envFile = resolveEnvFile(opts.envFile);

  let pulled: { image: string; digest: string | null };
  if (source === 'build') {
    if (!opts.buildDir) throw new ProviderError('--source build requires --build-dir DIR', 'args');
    pulled = await buildImage(opts.buildDir, image, runner);
  } else {
    pulled = await pullImage(image, source, runner);
  }

  // Schedule: from flag/env, or derived from the token on the backend by the
  // image itself (CEKI_PROVIDER_SCHEDULE_ID optional there).
  const scheduleRaw = opts.env?.CEKI_PROVIDER_SCHEDULE_ID ?? process.env.CEKI_PROVIDER_SCHEDULE_ID;
  const schedule = scheduleRaw != null && scheduleRaw !== '' ? Number.parseInt(String(scheduleRaw), 10) : undefined;
  const name = opts.name ?? defaultNameFor(schedule);

  const spec: ProviderSpec = {
    name,
    token,
    schedule: schedule != null && Number.isFinite(schedule) ? schedule : undefined,
    flavor: opts.env?.CEKI_PROVIDER_BROWSER === 'pseudo-yandex' ? 'pseudo-yandex' : 'chromium',
    image,
    runImage: pulled.image,
    source,
    envFile,
    env: opts.env ?? {},
    proxy: opts.proxy,
    proxyBypass: opts.proxyBypass,
    daemon: opts.daemon !== false,
    maxSessions: opts.maxSessions,
    daemonPort: opts.daemonPort,
    cdpStart: opts.cdpStart,
    displayStart: opts.displayStart,
    persist: opts.persist,
    storageKey: opts.storageKey,
    viewport: opts.viewport,
    relayUrl: opts.relayUrl,
    apiUrl: opts.apiUrl,
    verbose: opts.verbose,
    container: containerNameFor(name),
    createdAt: new Date().toISOString(),
    currentDigest: pulled.digest ?? undefined,
  };

  const rec = await recreateContainer(spec, runner);
  if (!rec.ok) throw new ProviderError(`docker run failed: ${rec.error}`, 'docker');
  upsertProvider(spec);
  return spec;
}

/** Stop and remove a container by registry name, and forget it. */
export async function downProvider(
  name: string,
  runner: typeof execCapture = execCapture,
): Promise<{ ok: boolean; removed: boolean }> {
  const spec = findProvider(name);
  const container = spec?.container ?? (name.startsWith('ceki-provider-') ? name : containerNameFor(name));
  const r = await runner('docker', ['rm', '-f', container], { timeoutMs: 30_000 });
  const removed = removeProvider(name);
  return { ok: r.code === 0, removed };
}

/** Whether the container is currently running. */
export async function containerRunning(
  container: string,
  runner: typeof execCapture = execCapture,
): Promise<boolean> {
  const r = await runner('docker', ['inspect', '-f', '{{.State.Running}}', container], { timeoutMs: 10_000 });
  return r.code === 0 && r.stdout.trim() === 'true';
}

/** Container logs tail. */
export async function providerLogs(
  name: string,
  tail = 200,
  runner: typeof execCapture = execCapture,
): Promise<string> {
  const spec = findProvider(name);
  const container = spec?.container ?? (name.startsWith('ceki-provider-') ? name : containerNameFor(name));
  const r = await runner('docker', ['logs', '--tail', String(tail), container], { timeoutMs: 20_000 });
  return `${r.stdout}${r.stderr}`;
}
