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
import { ConnectionLost, SessionNotFound, TimeoutError } from './errors.js';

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
import type { Profile } from './types.js';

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
        sendJson(res, 404, { ok: false, error: (e as Error).message });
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
    if (cached) {
      this._clients.delete(apiKey);
      // A disconnected client with no sessions is a husk (its reconnect, if
      // any, has nothing to bring back) — tear it down so its timers stop.
      // One that still holds sessions is mid-reconnect; leave it alone and
      // let it recover its own sessions while the new rent gets a fresh socket.
      if (!this._clientInUse(cached)) {
        try { await cached.disconnect(); } catch { /* ignore */ }
      }
    }
    const client = await Client.create(apiKey, connectOptions());
    this._clients.set(apiKey, client);
    return client;
  }

  /**
   * Drop a shared client whose socket went half-dead.
   *
   * Mirrors the python daemon: a rent that timed out or lost its connection
   * may still have a socket the relay no longer routes through (no close
   * frame, pongs keep coming), so every later rent through it would hang or
   * fail again. Its sessions are unreachable too — discarding them here is a
   * registry cleanup, not a browser stop: the relay/backend side already gave
   * up on them.
   */
  private async _dropClient(apiKey: string, client: Client): Promise<void> {
    if (this._clients.get(apiKey) === client) this._clients.delete(apiKey);
    for (const [sid, entry] of [...this._sessions]) {
      if (entry.client === client) this._sessions.delete(sid);
    }
    try { await client.disconnect(); } catch { /* ignore */ }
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
      // send; TimeoutError means the relay stopped routing rent/match through
      // it. Either way the client is not healthy — recreate and retry ONCE on a
      // fresh connection, like the python daemon does.
      await this._dropClient(apiKey, client);
      client = await this._clientFor(apiKey);
      try {
        browser = await client.rent(schedule, rentOpts);
      } catch (e2) {
        await this._dropClient(apiKey, client);
        throw e2;
      }
    }
    this._sessions.set(browser.sessionId, { client, browser });
    return {
      session_id: browser.sessionId,
      chat_topic_id: browser.chatTopicId,
      schedule_id: browser.scheduleId,
      slot: slot ?? null,
      vault_session_id: browser._vaultSessionId,
    };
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.navigate(url, 30000, {
      human: human ? undefined : false,
      content: params.content !== false,
      viewportOnly: Boolean(params.viewport_only),
    });
  }

  private async _handleClick(params: Record<string, unknown>): Promise<{ pointer: number[] }> {
    const sessionId = params.session_id as string;
    const x = params.x as number;
    const y = params.y as number;
    const human = params.human as boolean ?? true;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.click(x, y, human ? undefined : { human: false });
    return { pointer: [x, y] };
  }

  private async _handleType(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const text = params.text as string;
    const selector = params.selector as string | undefined;
    const human = params.human as boolean ?? true;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.type(text, human ? (selector ? { selector } : undefined) : { human: false });
  }

  private async _handleScroll(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const x = params.x as number;
    const y = params.y as number;
    const dy = params.dy as number;
    const human = params.human as boolean ?? true;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.scroll({ x, y, deltaY: dy, human: human ? undefined : false });
  }

  private async _handleSwitchTab(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.vault.restore(vaultId);
    return { ok: true, session_id: sessionId, vault_session_id: vaultId };
  }

  /** Snapshot the session's browser into a vault session, reusing its client. */
  private async _handleVaultSave(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    const reason = await entry.browser.waitUntilEnded();
    this._sessions.delete(sessionId);
    await this._maybeReleaseClient(entry.client);
    return { ended: true, reason };
  }

  private async _handleConfigure(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const maskingMode = params.masking_mode as boolean | undefined;
    const fingerprint = params.fingerprint as boolean | undefined;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.configure({ maskingMode, fingerprint });
  }

  private async _handleScreenshot(params: Record<string, unknown>): Promise<{ data: string }> {
    const sessionId = params.session_id as string;
    const full = params.full as boolean ?? false;
    const format = (params.format as 'png' | 'jpeg') ?? 'png';
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.page({
      url: (params.url as string | undefined) ?? undefined,
      viewportOnly: Boolean(params.viewport_only),
    });
  }

  private async _handleAction(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const node = params.node as string;
    if (!node) throw new Error('node required');
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.act(node, params.value as string | undefined);
  }

  private async _handleStop(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    await entry.browser.close();
    this._sessions.delete(sessionId);
    await this._maybeReleaseClient(entry.client);
  }

  private async _handleChatSend(params: Record<string, unknown>): Promise<{ message_id: string }> {
    const sessionId = params.session_id as string;
    const text = params.text as string;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    const result = await entry.browser.chat.send(text);
    return { message_id: result.messageId };
  }

  private async _handleChatNext(params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const sessionId = params.session_id as string;
    const timeout = params.timeout as number ?? 60;
    const since = params.since as string | undefined;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    const msgs = await entry.browser.chat.history({ since });
    if (msgs.length > 0) {
      const m = msgs[0];
      return { from: m.sender_id, text: m.text, ts: m.created_at };
    }
    return null;
  }

  private async _handleChatHistory(params: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const sessionId = params.session_id as string;
    const limit = params.limit as number ?? 50;
    const since = params.since as string | undefined;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    const msgs = await entry.browser.chat.history({ since, limit });
    return msgs.map((m) => ({ from: m.sender_id, text: m.text, ts: m.created_at }));
  }

  private async _handleCdp(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = params.session_id as string;
    const method = params.method as string;
    const cdpParams = params.params as Record<string, unknown> ?? {};
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.send({ method, params: cdpParams });
  }

  private async _handleProfileExport(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = params.session_id as string;
    const noSessionStorage = params.no_session_storage as boolean ?? false;
    const domains = params.domains as string | undefined;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.profile.export({
      domains: domains?.split(',').map(d => d.trim()),
      includeSessionStorage: !noSessionStorage,
    });
  }

  private async _handleProfileImport(params: Record<string, unknown>): Promise<void> {
    const sessionId = params.session_id as string;
    const profile = params.profile as Profile;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
    return await entry.browser.upload(selector, filePath, filename, mimeType);
  }

  private async _handleRequestCaptcha(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.session_id as string;
    const acceptance = params.acceptance as number ?? 60;
    const completion = params.completion as number ?? 120;
    const manual = params.manual as boolean ?? false;
    const entry = this._sessions.get(sessionId);
    if (!entry) throw new SessionNotFound();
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
