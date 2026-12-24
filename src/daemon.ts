/**
 * ceki-daemon — persistent renter-process for browser.ceki.me.
 *
 * Maintains persistent WebSocket sessions to the relay, exposing them via a
 * local HTTP/JSON IPC server. CLI commands route through the daemon when it is
 * running, avoiding the one-shot disconnect → no_session cycle.
 *
 * Architecture:
 * - HTTP server (node:http, async) accepting IPC requests on 127.0.0.1:18777
 * - DaemonServer class holds persistent Client + Map<sessionId, Browser>
 * - PID file at /tmp/ceki-daemon.pid
 * - SIGTERM/SIGINT triggers graceful shutdown: close browsers + WS, remove PID
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Client } from './client.js';
import type { Browser } from './browser.js';
import { cekiHome } from './state.js';
import { resolveConfig } from './config.js';
import { CaptchaTimeoutError, ConnectionLost, SessionExpired, SessionNotFound, TimeoutError } from './errors.js';

/**
 * Version of the SDK this process loaded, read from the published manifest.
 *
 * Deliberately a runtime read, not a hard-coded constant: the point is to
 * compare the daemon's loaded build against whatever the CLI sees on disk, and
 * a constant would need bumping in two places to stay honest. Resolved the
 * same way `ceki --version` does it (dist/../package.json), so both always
 * report the same number from the same file. Falls back to 'unknown' when the
 * bundle is used outside a package tree (tests, embedding).
 */
const SDK_VERSION: string = (() => {
  try {
    const pkgPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname), '..', 'package.json',
    );
    return (JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();
import type { ChatMessage, Match, Profile } from './types.js';

const DAEMON_HOST = '127.0.0.1';

/** Shape of the daemon's unauthenticated GET /health reply. */
export interface DaemonHealth {
  ok: boolean;
  pid?: number;
  /** SDK version the daemon process loaded at start; absent on pre-upgrade daemons. */
  version?: string;
  /** Live rentals held by the daemon; absent on pre-upgrade daemons. */
  sessions?: number;
  /** Owning SDK ('node' | 'python'); absent on pre-upgrade daemons. */
  runtime?: string;
  /**
   * API base URL the daemon serves (its contour: prod vs dev). Absent on
   * daemons that predate the field. A CLI must not route through a daemon
   * of another contour — the daemon's URL decides where the rent goes.
   */
  api_url?: string;
}

/**
 * PID file path for *this* daemon, scoped by port.
 *
 * The old single `/tmp/ceki-daemon.pid` was shared by every daemon on the
 * host, so a second one started under `CEKI_DAEMON_PORT` overwrote the file
 * and `daemon stop` SIGTERMed the wrong process: the daemon actually serving
 * requests kept running, rentals and all. Scoping by port keeps each
 * daemon's file naming its own process.
 */
export function pidFileFor(port: number): string {
  return `/tmp/ceki-daemon-${port}.pid`;
}

/** Resolve the daemon port from env (default 18777). */
export function daemonPort(): number {
  return Number.parseInt(process.env.CEKI_DAEMON_PORT ?? '18777', 10);
}

/** Load ~/.ceki/config KEY=VALUE lines into process.env (env wins). */
function loadConfig(): void {
  const configPath = path.join(cekiHome(), 'config');
  let content: string;
  try {
    content = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return;
  }
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (!key) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/** ConnectOptions builder — mirrors python _connect_options(). */
function connectOptions(): Partial<{ reconnect: boolean; apiUrl: string; relayUrl: string; chatUrl: string; basicAuth: [string, string] }> {
  const opts: Partial<{ reconnect: boolean; apiUrl: string; relayUrl: string; chatUrl: string; basicAuth: [string, string] }> = { reconnect: true };
  if (process.env.CEKI_API_URL) opts.apiUrl = process.env.CEKI_API_URL;
  if (process.env.CEKI_RELAY_URL) opts.relayUrl = process.env.CEKI_RELAY_URL;
  if (process.env.CEKI_CHAT_URL) opts.chatUrl = process.env.CEKI_CHAT_URL;
  if (process.env.CEKI_BASIC_AUTH_USER && process.env.CEKI_BASIC_AUTH_PASS) {
    opts.basicAuth = [process.env.CEKI_BASIC_AUTH_USER, process.env.CEKI_BASIC_AUTH_PASS];
  }
  return opts;
}

// ── Health check ──────────────────────────────────────────────────────────

/**
 * Check whether a daemon is running on *port*.
 *
 * `/health` alone decides. The PID file is a pointer for signalling a process,
 * not a liveness signal: both SDKs and both installed versions have to agree on
 * "is there a daemon here", and the Python daemon (like older node builds)
 * writes the legacy single `/tmp/ceki-daemon.pid`, never the per-port file.
 * Gating discovery on the per-port file made this answer `false` against a
 * healthy Python daemon, so every caller silently fell back to one-shot.
 */
export async function isRunning(port?: number): Promise<boolean> {
  try {
    const health = await checkHealth(port);
    if (health?.ok !== true) return false;
    return sameContour(health);
  } catch {
    return false;
  }
}

/**
 * Whether a daemon serves the same contour as this CLI (same API base URL).
 *
 * Prod and dev run their daemons on the same host. A daemon rents through
 * the URL it was started with, not the caller's — so routing a dev CLI at a
 * prod daemon silently sends the rent to prod. Returns true for daemons
 * that do not report `api_url` (pre-field builds): they cannot prove a
 * mismatch.
 */
export function sameContour(health: DaemonHealth | null): boolean {
  const got = health?.api_url;
  if (!got) return true;
  const want = normalizeApiUrl(resolveConfig().apiUrl);
  const have = normalizeApiUrl(String(got));
  if (have === want) return true;
  if (!_contourWarned) {
    _contourWarned = true;
    process.stderr.write(
      `daemon on this port serves ${have} (contour mismatch: this CLI is configured for ${want}) — ignoring it\n`,
    );
  }
  return false;
}

let _contourWarned = false;

function normalizeApiUrl(u: string): string {
  return u.trim().replace(/\/+$/, '');
}

/**
 * Check if daemon is running via HTTP GET /health.
 * Used by the CLI and rent auto-start logic.
 * @param port — override port (default from env CEKI_DAEMON_PORT or 18777)
 */
export async function checkHealth(port?: number): Promise<DaemonHealth | null> {
  try {
    const p = port ?? daemonPort();
    const resp = await fetch(`http://${DAEMON_HOST}:${p}/health`);
    if (!resp.ok) return null;
    return await resp.json() as DaemonHealth;
  } catch {
    return null;
  }
}

/**
 * Version the *running* daemon loaded, or null when it predates this field.
 *
 * A daemon is a long-lived process holding the SDK modules it loaded at start,
 * so `npm i -g @ceki/sdk` does not affect it: the new CLI talks to an old
 * in-memory daemon. Reporting the version in /health lets the CLI notice the
 * mismatch instead of silently routing new flags at code that predates them.
 */
export function daemonVersion(health: DaemonHealth | null): string | null {
  const v = health?.version;
  return typeof v === 'string' && v ? v : null;
}

// ── Endpoint dispatch ─────────────────────────────────────────────────────

type HandlerFn = (params: Record<string, unknown>) => Promise<unknown>;

const _ENDPOINTS: Record<string, string> = {
  '/rent': '_handleRent',
  '/adopt': '_handleAdopt',
  '/navigate': '_handleNavigate',
  '/click': '_handleClick',
  '/type': '_handleType',
  '/scroll': '_handleScroll',
  '/switch-tab': '_handleSwitchTab',
  '/configure': '_handleConfigure',
  '/screenshot': '_handleScreenshot',
  '/snapshot': '_handleSnapshot',
  '/page': '_handlePage',
  '/action': '_handleAction',
  '/stop': '_handleStop',
  '/chat/send': '_handleChatSend',
  '/chat/next': '_handleChatNext',
  '/chat/send-image': '_handleChatSendImage',
  '/chat/history': '_handleChatHistory',
  '/cdp': '_handleCdp',
  '/profile/export': '_handleProfileExport',
  '/profile/import': '_handleProfileImport',
  '/upload': '_handleUpload',
  '/request-captcha': '_handleRequestCaptcha',
  '/vault/apply': '_handleVaultApply',
  '/vault/save': '_handleVaultSave',
  '/wait': '_handleWait',
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// ── DaemonServer ──────────────────────────────────────────────────────────

export class DaemonServer {
  readonly host: string;
  readonly port: number;
  private _httpd: http.Server | null = null;
  /** Map<sessionId, {client, browser}> — each rent creates its own client. */
  private _sessions: Map<string, { client: Client; browser: Browser }> = new Map();
  /**
   * One relay client per API key, reused by every rent it makes.
   *
   * A fresh client per rent (the previous behaviour) means a fresh WebSocket
   * per rent under the same token: the relay addresses a renter by id, so the
   * newest socket took over delivery and the older rentals stopped receiving
   * their cdp_responses. The python daemon already shared the client for this
   * exact reason; this is the mirrored fix.
   */
  private _clients: Map<string, Client> = new Map();
  /**
   * Session ids currently being re-attached (resume in flight), so parallel
   * requests for the same forgotten session wait for one resume instead of
   * sending several `resume` messages for it.
   */
  private _reattaching: Map<string, Promise<Browser>> = new Map();
  /**
   * Single-flight per API key for opening a shared client.
   *
   * Two parallel /rent on a cold daemon both saw no cached client and both
   * called Client.create(): two relay sockets under one agent token, one of
   * them dropped from `_clients` and never closed — the relay routes to the
   * newest socket, so the surviving one goes deaf. The first caller creates
   * the client; the rest wait for the same promise.
   */
  private _connecting: Map<string, Promise<Client>> = new Map();

  constructor(host: string = DAEMON_HOST, port?: number) {
    this.host = host;
    this.port = port ?? daemonPort();
  }

  // ── start / stop ───────────────────────────────────────────────────────

  /** Start the HTTP server (async, resolves when listening). */
  async start(): Promise<void> {
    if (this._httpd) throw new Error('daemon already started');

    const pidFile = pidFileFor(this.port);

    // PID file — check for stale PID
    if (fs.existsSync(pidFile)) {
      if (!(await isRunning(this.port))) {
        // Stale PID — clean up and continue
        try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
        process.stderr.write('daemon: removed stale PID file\n');
      } else {
        throw new Error(`already running (pid ${fs.readFileSync(pidFile, 'utf-8').trim()})`);
      }
    }

    return new Promise<void>((resolve, reject) => {
      this._httpd = http.createServer((req, res) => { void this._handleRequest(req, res); });

      this._httpd.on('error', (err) => reject(err));
      this._httpd.listen(this.port, this.host, () => {
        // Write PID file
        fs.writeFileSync(pidFile, String(process.pid));
        process.stderr.write(`daemon started — ${this.host}:${this.port} (pid ${process.pid})\n`);
        resolve();
      });
    });
  }

  /** Stop HTTP server and clean up all sessions. */
  async stop(): Promise<void> {
    process.stderr.write(`shutting down (closing ${this._sessions.size} session(s))\n`);
    // Close all browser sessions
    for (const [sessionId, entry] of this._sessions) {
      try {
        await entry.browser.close();
      } catch {
        // ignore per-session close errors
      }
    }
    this._sessions.clear();
    for (const client of this._clients.values()) {
      try { await client.disconnect(); } catch { /* ignore */ }
    }
    this._clients.clear();
    // Close HTTP server
    if (this._httpd) {
      await new Promise<void>((resolve) => this._httpd!.close(() => resolve()));
      this._httpd = null;
    }
    // Remove PID file
    try {
      fs.rmSync(pidFileFor(this.port), { force: true });
    } catch {
      // ignore
    }
  }

  // ── request handling ────────────────────────────────────────────────────

  private async _handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);

    // Health endpoint: GET /health returns liveness without auth.
    if (url.pathname === '/health') {
      if (req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: SDK_VERSION,
          // Live rentals held by this daemon. Callers that restart it on a
          // version change use this to avoid killing sessions in flight.
          sessions: this._sessions.size,
          // Which SDK owns this daemon. Both SDKs serve the same port with the
          // same /health shape, so a caller about to restart it must know which
          // language the replacement has to be written in — otherwise node
          // restarts a python daemon as a node one (or the reverse) and changes
          // the implementation under the operator.
          runtime: 'node',
          // The contour this daemon serves (its resolved API base URL).
          api_url: resolveConfig().apiUrl,
        });
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }

    // All other endpoints are POST-only.
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const handlerName = _ENDPOINTS[url.pathname];
    if (!handlerName) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    let params: Record<string, unknown> = {};
    if (body) {
      try {
        params = JSON.parse(body);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
    }
    try {
      const handler = (this as unknown as Record<string, HandlerFn>)[handlerName];
      if (!handler) throw new Error(`handler ${handlerName} not implemented`);
      const result = await handler.call(this, params);
      sendJson(res, 200, { ok: true, result });
    } catch (e) {
      if (e instanceof SessionNotFound) {
        // `code` lets the CLI tell "this daemon has no such session" from
        // "this daemon build does not know the route" — both are HTTP 404.
        sendJson(res, 404, { ok: false, error: (e as Error).message, code: 'session_not_found' });
        return;
      }
      sendJson(res, 500, { ok: false, error: (e as Error).message });
    }
  }

  // ── endpoint handlers ───────────────────────────────────────────────────

  /**
   * A connected client for this API key, reused across rents.
   *
   * A cached client may be a husk — the socket went away when its last session
   * ended, or a reconnect gave up — and a husk answers every rent with
   * `ConnectionLost('WebSocket not connected')` without touching the network.
   * Hand it out only while it is actually connected; otherwise open a fresh
   * one. A `new Client(...)` without `_connect()` has `_ws = null` and fails
   * exactly like that, which is why clients come from `Client.create()`.
   */
  private async _clientFor(apiKey: string): Promise<Client> {
    const cached = this._clients.get(apiKey);
    if (cached?.isConnected) return cached;
    // Two parallel /rent on a cold daemon: the second caller must wait for
    // the socket the first is opening instead of opening a rival one.
    const pending = this._connecting.get(apiKey);
    if (pending) return pending;
    const attempt = (async () => {
      const again = this._clients.get(apiKey);
      if (again?.isConnected) return again;
      if (again) {
        this._clients.delete(apiKey);
        // The old client is done either way: a disconnected client with no
        // sessions is a husk (its reconnect, if any, has nothing to bring back),
        // and one that still holds sessions is mid-reconnect — its reconnect
        // would resume those sessions on a rival socket and take delivery back
        // from the replacement below. It is disconnected, and its sessions are
        // re-attached on the fresh client.
        try { await again.disconnect(); } catch { /* ignore */ }
      }
      const client = await Client.create(apiKey, connectOptions());
      this._clients.set(apiKey, client);
      // A rent that times out at 90s can still be matched by the relay later.
      // That session is live and billing; hand it to the daemon instead of
      // leaving it unowned.
      client.onLateMatch((m) => { void this._adoptLateMatch(apiKey, m); });
      // The key's sessions were on the old socket; the relay will not route to
      // them until they are resumed on this one. Not awaited: a rent should not
      // wait behind other sessions' resumes.
      void this._reattachSessions(apiKey, client);
      return client;
    })();
    this._connecting.set(apiKey, attempt);
    try {
      return await attempt;
    } finally {
      if (this._connecting.get(apiKey) === attempt) this._connecting.delete(apiKey);
    }
  }

  /**
   * Drop a shared client whose socket went half-dead.
   *
   * A rent that timed out or lost its connection may leave a socket the relay
   * no longer routes through (no close frame, pongs keep coming), so the
   * cached client must not be reused for new rents.
   *
   * It does NOT take the sessions with it. All rentals of one API key share
   * this client, so a single failed rent (a 90s rent timeout, a relay hiccup)
   * used to wipe every other worker's live rental out of the registry — the
   * sessions stayed alive and billing on the relay, and every command on them
   * answered `session not found`. The sessions are left in the registry: they
   * are re-attached on the replacement client (`_reattachSessions`, which
   * `_clientFor` runs whenever it opens a new socket for the key).
   */
  private async _dropClient(apiKey: string, client: Client): Promise<void> {
    if (this._clients.get(apiKey) === client) this._clients.delete(apiKey);
    try { await client.disconnect(); } catch { /* ignore */ }
  }

  /**
   * Re-register every session this daemon holds onto *client*.
   *
   * Called after a fresh shared client is opened for the key: the old
   * connection is gone, so the relay no longer associates those sessions with
   * us. Each is resumed over the new socket (the same reclamation a reconnect
   * does for the sessions it still tracks) and moved to the new client's
   * registry.
   *
   * Best effort per session: a rental the relay has already reaped is dropped
   * from the registry, one that is merely slow to answer stays where it was
   * and will be retried by `/adopt` on the next command for it.
   */
  private async _reattachSessions(apiKey: string, newClient: Client): Promise<void> {
    const orphans = [...this._sessions].filter(
      ([, entry]) => entry.client !== newClient && (entry.client as Client)._apiKey === apiKey,
    );
    if (orphans.length === 0) return;
    process.stderr.write(`daemon: re-attaching ${orphans.length} session(s) to a fresh client\n`);
    await Promise.allSettled(orphans.map(async ([sid]) => {
      // If a command already re-attached this session on the new client while
      // we were waiting, leave it alone.
      if (this._sessions.get(sid)?.client === newClient) return;
      try {
        const browser = await this._resumeOnce(sid, apiKey);
        this._sessions.set(sid, { client: newClient, browser });
        process.stderr.write(`daemon: re-attached session ${sid}\n`);
      } catch (e) {
        if (e instanceof SessionNotFound || e instanceof SessionExpired) {
          this._sessions.delete(sid);
          return;
        }
        process.stderr.write(`daemon: could not re-attach session ${sid}: ${(e as Error).message}\n`);
      }
    }));
  }

  /**
   * Resume *sessionId* on the key's current client, at most one resume in
   * flight per session. Parallel callers (a command racing reconnection, two
   * workers on the same forgotten session) all await the same resume and all
   * see its outcome.
   */
  private async _resumeOnce(sessionId: string, apiKey: string): Promise<Browser> {
    const inflight = this._reattaching.get(sessionId);
    if (inflight) return inflight;
    const existing = this._sessions.get(sessionId);
    const cached = this._clients.get(apiKey);
    if (existing && cached && existing.client === cached && cached.isConnected) {
      return existing.browser; // already on the key's live client
    }
    const attempt = (async () => {
      const client = await this._clientFor(apiKey);
      const browser = await client.resume(sessionId, { human: null });
      this._sessions.set(sessionId, { client, browser });
      this._watchSessionEnd(sessionId, { client, browser });
      return browser;
    })();
    this._reattaching.set(sessionId, attempt);
    try {
      return await attempt;
    } finally {
      if (this._reattaching.get(sessionId) === attempt) this._reattaching.delete(sessionId);
    }
  }

  /**
   * The registry entry for a session, healed onto the key's current client.
   *
   * An entry may still point at a client the daemon has since replaced (a
   * failed rent drops the shared client and re-attaches its sessions in the
   * background). Commands must not go out over that dead socket: the session
   * is resumed on the live client first.
   */
  private async _sessionFor(sessionId: string): Promise<{ client: Client; browser: Browser }> {
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    const apiKey = (entry.client as Client | undefined)?._apiKey;
    if (!apiKey) return entry; // stub entry without a client identity
    const current = this._clients.get(apiKey);
    const healthy = entry.client === current && current?.isConnected === true;
    if (healthy) return entry;
    // Entries whose browser is a stub (tests, mostly) have no resume to run.
    if (typeof (entry.browser as Browser | undefined)?.waitUntilEnded !== 'function') return entry;
    await this._resumeOnce(sessionId, apiKey);
    return this._sessions.get(sessionId) ?? entry;
  }

  /**
   * Take a session the daemon does not hold back under its wing.
   *
   * The rental already exists on the relay (it was rented one-shot while the
   * daemon was not running, or its registry entry was lost); `resume` on the
   * daemon's shared socket makes it commandable again and puts it back into
   * `_sessions`, so the caller's next request succeeds. This is what lets
   * `navigate`/`snapshot`/`stop` on a "forgotten" session self-heal instead of
   * answering `session not found` forever.
   */
  private async _handleAdopt(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    if (!sessionId) throw new Error('session_id required');
    if (this._sessions.has(sessionId)) {
      const entry = await this._sessionFor(sessionId);
      return { session_id: sessionId, adopted: false, schedule_id: entry.browser.scheduleId };
    }
    const apiKey = params.api_key as string;
    if (!apiKey) throw new Error('api_key required');
    const browser = await this._resumeOnce(sessionId, apiKey);
    return { session_id: sessionId, adopted: true, schedule_id: browser.scheduleId };
  }

  /**
   * Drop a session from the registry when the rental has ended on the relay.
   *
   * Sessions that die by themselves (provider gone, reaped, `session.end` from
   * elsewhere) used to stay in `_sessions` forever: `/health` reported a
   * non-zero `sessions` count with no live rentals behind it, and the entry
   * was only cleaned up if the daemon happened to notice the end. This runs
   * the same cleanup for every handler's browser.
   */
  private _watchSessionEnd(sessionId: string, entry: { client: Client; browser: Browser }): void {
    if (typeof entry.browser.waitUntilEnded !== 'function') return;
    void entry.browser.waitUntilEnded().then(async () => {
      const current = this._sessions.get(sessionId);
      if (current !== entry) return; // replaced or already removed
      this._sessions.delete(sessionId);
      await this._maybeReleaseClient(entry.client);
    }).catch(() => { /* never break the caller */ });
  }

  /** Drop the shared client once it has no live rentals left to serve. */
  private async _maybeReleaseClient(client: Client): Promise<void> {
    for (const entry of this._sessions.values()) {
      if (entry.client === client) return; // still in use
    }
    for (const [apiKey, cached] of [...this._clients]) {
      if (cached !== client) continue;
      this._clients.delete(apiKey);
      try { await client.disconnect(); } catch { /* ignore */ }
    }
  }

  private async _handleRent(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const apiKey = params.api_key as string;
    const schedule = params.schedule as number;
    const mode = (params.mode as 'incognito' | 'main') ?? 'incognito';
    const fingerprintFrom = params.fingerprint_from as string | undefined;
    const vaultRaw = params.vault as string | number | undefined;
    const slot = params.slot as number | undefined;

    let client = await this._clientFor(apiKey);
    let fpData: boolean | Record<string, unknown> = true;
    if (fingerprintFrom) {
      const profile = JSON.parse(fs.readFileSync(fingerprintFrom, 'utf-8'));
      fpData = profile.fingerprint || true;
    }
    let vault: number | Record<string, unknown> | undefined;
    if (vaultRaw != null && String(vaultRaw).trim() !== '') {
      const asNum = Number(vaultRaw);
      vault = Number.isNaN(asNum) ? (JSON.parse(String(vaultRaw)) as Record<string, unknown>) : asNum;
    }
    const rentOpts = { human: null, fingerprint: fpData, mode, vault, slot };
    let browser: Browser;
    try {
      browser = await client.rent(schedule, rentOpts);
    } catch (e) {
      if (!(e instanceof ConnectionLost || e instanceof TimeoutError)) {
        // An ordinary refusal (provider_offline, busy, …): the socket is fine,
        // keep it. Only a client that is already disconnected is a husk worth
        // dropping — and never one that still serves live sessions.
        if (!client.isConnected && !this._clientInUse(client)) await this._dropClient(apiKey, client);
        throw e;
      }
      // ConnectionLost on a cached client means its socket was gone before the
      // send; TimeoutError means the relay has not answered match in 90s.
      // Either way this rent will not use the client again — recreate it and
      // retry ONCE on a fresh connection, like the python daemon does. The
      // client's OTHER sessions are not discarded: `_clientFor` re-attaches
      // them on the replacement socket, so a rent timeout on one worker does
      // not knock every other worker's live rental out of the registry.
      await this._dropClient(apiKey, client);
      client = await this._clientFor(apiKey);
      try {
        browser = await client.rent(schedule, rentOpts);
      } catch (e2) {
        await this._dropClient(apiKey, client);
        throw e2;
      }
    }
    const entry = { client, browser };
    this._sessions.set(browser.sessionId, entry);
    this._watchSessionEnd(browser.sessionId, entry);
    return {
      session_id: browser.sessionId,
      chat_topic_id: browser.chatTopicId,
      schedule_id: browser.scheduleId,
      slot: slot ?? null,
      vault_session_id: browser._vaultSessionId,
    };
  }

  /**
   * Register a session the relay matched after the daemon's rent call had
   * already timed out. No caller is waiting for it; the CLI that asked will
   * one-shot-resume the same id and then talk to the daemon about it, so the
   * daemon must already have it registered.
   */
  private async _adoptLateMatch(apiKey: string, match: Match): Promise<void> {
    const sid = String(match.session_id);
    if (!sid || this._sessions.has(sid)) return;
    try {
      await this._resumeOnce(sid, apiKey);
      process.stderr.write(`daemon: registered late-matched session ${sid}\n`);
    } catch (e) {
      process.stderr.write(`daemon: could not register late-matched session ${sid}: ${(e as Error).message}\n`);
    }
  }

  /** True if any live session in the registry is served by this client. */
  private _clientInUse(client: Client): boolean {
    for (const entry of this._sessions.values()) {
      if (entry.client === client) return true;
    }
    return false;
  }

  private async _handleNavigate(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const url = params.url as string;
    const human = params.human as boolean ?? true;
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.navigate(url, 30000, {
      human: human ? undefined : false,
      content: params.content !== false,
      viewportOnly: Boolean(params.viewport_only),
      solveChallenge: Boolean(params.solve_challenge),
    });
  }

  private async _handleClick(params: Record<string, unknown>): Promise<{ pointer: number[] }> {
    const sessionId = params.session_id as string;
    const x = params.x as number;
    const y = params.y as number;
    const human = params.human as boolean ?? true;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.click(x, y, human ? undefined : { human: false });
    return { pointer: [x, y] };
  }

  private async _handleType(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const text = params.text as string;
    const selector = params.selector as string | undefined;
    const human = params.human as boolean ?? true;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.type(text, human ? (selector ? { selector } : undefined) : { human: false });
  }

  private async _handleScroll(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const x = params.x as number;
    const y = params.y as number;
    const dy = params.dy as number;
    const human = params.human as boolean ?? true;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.scroll({ x, y, deltaY: dy, human: human ? undefined : false });
  }

  private async _handleSwitchTab(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.switchTab();
  }

  /**
   * Apply a vault session into a rental the daemon already holds.
   *
   * This is why the endpoint exists: the CLI used to open its OWN connection
   * for `vault apply --session` (connect -> resume -> restore -> disconnect)
   * while the daemon held the same rental. A second socket under one agent
   * token is exactly what makes a renter's commands go out and its responses
   * land nowhere, so the profile is replayed through the session's existing
   * client instead.
   */
  private async _handleVaultApply(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const vaultId = Number(params.vault_id);
    if (!Number.isFinite(vaultId)) throw new Error('vault_id is required');
    const entry = await this._sessionFor(sessionId);
    await entry.browser.vault.restore(vaultId);
    return { ok: true, session_id: sessionId, vault_session_id: vaultId };
  }

  /** Snapshot the session's browser into a vault session, reusing its client. */
  private async _handleVaultSave(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    const id = await entry.browser.vault.save({
      label: (params.label as string | null) ?? null,
      includeSessionStorage: params.include_session_storage !== false,
      overwrite: Boolean(params.overwrite),
      meta: params.meta as Record<string, unknown> | undefined,
    });
    return { ok: true, id, session_id: sessionId };
  }

  /**
   * Block until the rental ends, on the daemon's own connection.
   *
   * `ceki wait` used to do this one-shot: a needless second socket opened for
   * the whole lifetime of the rental, just to watch it finish.
   */
  private async _handleWait(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    const reason = await entry.browser.waitUntilEnded();
    this._sessions.delete(sessionId);
    await this._maybeReleaseClient(entry.client);
    return { ended: true, reason };
  }

  private async _handleConfigure(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const maskingMode = params.masking_mode as boolean | undefined;
    const fingerprint = params.fingerprint as boolean | undefined;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.configure({ maskingMode, fingerprint });
  }

  private async _handleScreenshot(params: Record<string, unknown>): Promise<{ data: string }> {
    const sessionId = params.session_id as string;
    const full = params.full as boolean ?? false;
    const format = (params.format as 'png' | 'jpeg') ?? 'png';
    const entry = await this._sessionFor(sessionId);
    let data: Buffer;
    if (format === 'jpeg') {
      const result = await entry.browser.screenshot({ format: 'base64', fullPage: full, _cdpFormat: 'jpeg' });
      data = Buffer.from((result as { data: string }).data, 'base64');
    } else {
      data = await entry.browser.screenshot({ format: 'png', fullPage: full }) as Buffer;
    }
    return { data: data.toString('base64') };
  }

  private async _handleSnapshot(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    const snap = await entry.browser.snapshot();
    const chatList = snap.chat.map((m) => ({
      from: m.sender_id,
      text: m.text,
      ts: m.created_at,
    }));
    return { screenshot: snap.screenshot, chat: chatList, ts: snap.ts.toISOString() };
  }

  private async _handlePage(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.page({
      url: (params.url as string | undefined) ?? undefined,
      viewportOnly: Boolean(params.viewport_only),
    });
  }

  private async _handleAction(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const node = params.node as string;
    if (!node) throw new Error('node required');
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.act(node, params.value as string | undefined);
  }

  private async _handleStop(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const entry = await this._sessionFor(sessionId);
    await entry.browser.close();
    this._sessions.delete(sessionId);
    await this._maybeReleaseClient(entry.client);
  }

  private async _handleChatSend(params: Record<string, unknown>): Promise<{ message_id: string }> {
    const sessionId = params.session_id as string;
    const text = params.text as string;
    const entry = await this._sessionFor(sessionId);
    const result = await entry.browser.chat.send(text);
    return { message_id: result.messageId };
  }

  private async _handleChatSendImage(params: Record<string, unknown>): Promise<{ message_id: string }> {
    const sessionId = params.session_id as string;
    const filePath = params.file_path as string;
    const text = params.text as string | undefined;
    if (!filePath) throw new Error('file_path required');
    const entry = await this._sessionFor(sessionId);
    if (text) await entry.browser.chat.send(text);
    const result = await entry.browser.chat.sendImage(filePath);
    return { message_id: result.messageId };
  }

  private async _handleChatNext(params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const sessionId = params.session_id as string;
    const timeout = typeof params.timeout === 'number' && params.timeout > 0 ? params.timeout : 60;
    const since = params.since as string | undefined;
    const entry = await this._sessionFor(sessionId);

    const msgs = await entry.browser.chat.history({ since });
    // The chat service ignores `since` and returns the newest `limit`
    // messages ASC, so a message already seen comes back on every call.
    // Filter client-side against `since` and take the newest unread (the
    // last item — the list is oldest-first).
    const unread = msgs.filter(
      (m) => !m.deleted_at && (!since || m.created_at > since),
    );
    if (unread.length > 0) {
      const m = unread[unread.length - 1];
      return { from: m.sender_id, text: m.text, ts: m.created_at };
    }

    // Nothing unread: wait for a message up to `timeout` seconds, like the
    // one-shot path. Answering `null` immediately made `ceki chat <sid> next`
    // a busy loop instead of a wait.
    const msg = await new Promise<ChatMessage | null>((resolve) => {
      let done = false;
      const handler = (m: ChatMessage): void => {
        if (done) return;
        if (m.deleted_at || (since && m.created_at <= since)) return;
        done = true;
        clearTimeout(timer);
        entry.browser.chat.offMessage(handler);
        resolve(m);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        entry.browser.chat.offMessage(handler);
        resolve(null);
      }, timeout * 1000);
      entry.browser.chat.onMessage(handler);
    });
    return msg ? { from: msg.sender_id, text: msg.text, ts: msg.created_at } : null;
  }

  private async _handleChatHistory(params: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const sessionId = params.session_id as string;
    const limit = params.limit as number ?? 50;
    const since = params.since as string | undefined;
    const entry = await this._sessionFor(sessionId);
    const msgs = await entry.browser.chat.history({ since, limit });
    return msgs.map((m) => ({ from: m.sender_id, text: m.text, ts: m.created_at }));
  }

  private async _handleCdp(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = params.session_id as string;
    const method = params.method as string;
    const cdpParams = params.params as Record<string, unknown> ?? {};
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.send({ method, params: cdpParams });
  }

  private async _handleProfileExport(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = params.session_id as string;
    const noSessionStorage = params.no_session_storage as boolean ?? false;
    const domains = params.domains as string | undefined;
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.profile.export({
      domains: domains?.split(',').map(d => d.trim()),
      includeSessionStorage: !noSessionStorage,
    });
  }

  private async _handleProfileImport(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const profile = params.profile as Profile;
    const entry = await this._sessionFor(sessionId);
    // profile.ts import() validates schema_version (1|2) and throws a clear
    // error otherwise; pass the raw record through so the browser-side
    // validation (not a TS cast) is the source of truth.
    await entry.browser.profile.import(profile);
  }

  private async _handleUpload(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = params.session_id as string;
    const selector = params.selector as string;
    const filePath = params.file_path as string;
    const filename = params.filename as string | undefined;
    const mimeType = params.mime_type as string | undefined;
    const entry = await this._sessionFor(sessionId);
    return await entry.browser.upload(selector, filePath, filename, mimeType);
  }

  private async _handleRequestCaptcha(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const acceptance = params.acceptance as number ?? 60;
    const completion = params.completion as number ?? 120;
    const manual = params.manual as boolean ?? false;
    const entry = await this._sessionFor(sessionId);
    try {
      const result = await entry.browser.requestCaptcha({
        acceptanceTimeout: acceptance,
        completionTimeout: completion,
        autoAccept: !manual,
      });
      return {
        solved: result.solved,
        proof_message_id: result.proofMessageId,
        cancel_reason: result.cancelReason,
        child_event_id: result.childEventId,
        correction_id: result.correctionId,
      };
    } catch (e) {
      if (e instanceof CaptchaTimeoutError) {
        // Same shape the one-shot CLI path outputs on a timeout.
        return {
          solved: false,
          cancel_reason: `timeout:${e.phase}`,
          child_event_id: null,
          correction_id: null,
        };
      }
      throw e;
    }
  }
}

// ── Entry point ───────────────────────────────────────────────────────────

export function main(): void {
  loadConfig(); // ~/.ceki/config → process.env

  const server = new DaemonServer();

  // Graceful shutdown on SIGTERM/SIGINT
  const shutdown = async (): Promise<void> => {
    try {
      await server.stop();
    } catch {
      // ignore shutdown errors
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });

  server.start().catch((err: Error) => {
    process.stderr.write(`daemon failed to start: ${err.message}\n`);
    process.exit(1);
  });
}

// Daemon is started only via `ceki daemon start` command (cmdDaemon in cli.ts).
// No standalone dist/daemon.js entry point (tsup bundles daemon into cli.js).
// Auto-main guard removed — it incorrectly triggered on every CLI invocation
// because import.meta.url in the bundle points to cli.js.
