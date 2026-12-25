#!/usr/bin/env node

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { connect, Client } from './client.js';
import {
  CekiBrowserError,
  AuthError,
  CaptchaTimeoutError,
  SessionNotFound,
  SessionExpired,
  NotOwner,
  TimeoutError,
  ConnectionLost,
  TransportError,
} from './errors.js';
import { saveSession, loadSession, deleteSession, getLastSeenTs, updateLastSeenTs, cekiHome } from './state.js';
import type { ConnectOptions, ChatMessage } from './types.js';
import type { Browser } from './browser.js';
import { cmdContract, cmdHire, cmdTimelog } from './contract-cli.js';
import { DaemonServer, checkHealth, daemonVersion, isRunning, pidFileFor, sameContour } from './daemon.js';
import { onDiskVersion, restartDaemon, syncDaemonVersion } from './daemon-sync.js';
import { daemonRequest } from './daemon-ipc.js';
import { spawn } from 'node:child_process';

/** Load ~/.ceki/config KEY=VALUE lines into process.env (env wins). Silently skip if missing. */
function loadConfig(): void {
  const configPath = path.join(cekiHome(), 'config');
  let content: string;
  try {
    content = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return; // silently skip if file doesn't exist or can't be read
  }
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (!key) continue;
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    // env wins: only set if not already defined
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function out(data: unknown): void {
  process.stdout.write(JSON.stringify(data) + '\n');
}

function err(error: string, code = 'error'): void {
  process.stderr.write(JSON.stringify({ error, code }) + '\n');
}

function getApiKey(): string {
  const key = process.env.CEKI_AGENT_TOKEN ?? process.env.CEKI_API_KEY;
  if (!key) {
    // Same precedence as resolveToken() in contract.ts: an agent's own token
    // may live in either variable, so both names are accepted.
    err('neither CEKI_AGENT_TOKEN nor CEKI_API_KEY is set', 'auth');
    process.exit(2);
  }
  return key;
}

function connectOptions(): Partial<ConnectOptions> {
  return { reconnect: false };
}

async function resumeBrowser(apiKey: string, sessionId: string): Promise<[Client, Browser]> {
  const client = await connect(apiKey, connectOptions());
  const browser = await client.resume(sessionId, { human: null });
  return [client, browser];
}

async function closeClient(client: Client): Promise<void> {
  try { await client.disconnect(); } catch { /* ignore */ }
}

/**
 * Send a request to the daemon IPC. Caller MUST check isRunning() first.
 *
 * Session-scoped requests self-heal: a session the daemon does not know is
 * re-attached on the daemon's own socket and the request retried once (see
 * `daemonRequest` in daemon-ipc.ts).
 */
async function _daemonRequest(path: string, params: Record<string, unknown> = {}): Promise<unknown | null> {
  return daemonRequest(path, params);
}

/**
 * A daemon-side failure on a command.
 *
 * A session the relay no longer knows (SessionNotFound) is a terminal answer:
 * exit 3 / `session_not_found`, the same as the one-shot path.
 *
 * A daemon that is alive is holding the relay socket for this API key. The
 * relay addresses a renter by id and the newest socket takes over delivery,
 * so having the CLI open its own connection while the daemon serves rentals
 * steals every (re)connect's responses from the sessions the daemon holds.
 * That is why a daemon-side failure on a live daemon is reported as such
 * (exit 6) instead of falling back to one-shot: the fix for the rental is in
 * the daemon (retry, `ceki daemon restart` when it is stuck), not a second
 * socket. One-shot stays the path when no daemon is running at all.
 */
function _daemonCommandFailed(path: string, e: unknown): void {
  if (e instanceof SessionNotFound) throw e;
  err(`${path}: daemon error: ${(e as Error)?.message ?? String(e)}`, 'daemon');
  process.exit(6);
}

/**
 * Register a one-shot rent with the daemon, best effort.
 *
 * A rent that the CLI made itself (the daemon was not running, or the daemon's
 * /rent failed and the CLI fell back) lives on the relay but not in the
 * daemon's registry. If a daemon happens to be running, hand it the session
 * right away so the next command does not have to self-heal first.
 */
async function _adoptIntoDaemon(sessionId: string): Promise<void> {
  try {
    if (!(await isRunning())) return;
    const apiKey = process.env.CEKI_AGENT_TOKEN ?? process.env.CEKI_API_KEY;
    if (!apiKey) return;
    await daemonRequest('/adopt', { session_id: sessionId, api_key: apiKey });
  } catch {
    /* the command still succeeded — the next one will retry via /adopt */
  }
}

function parseBool(val: string): boolean {
  return val === 'true' || val === '1' || val === 'yes';
}

// --- Command handlers ---

async function cmdRent(args: string[]): Promise<void> {
  let scheduleId: number | null = null;
  let fingerprintFrom: string | null = null;
  let vault: string | null = null;
  let slot: number | null = null;
  let mode: 'incognito' | 'main' = 'incognito';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--schedule' && args[i + 1]) scheduleId = parseInt(args[++i], 10);
    if (args[i] === '--fingerprint-from' && args[i + 1]) fingerprintFrom = args[++i];
    if (args[i] === '--vault' && args[i + 1]) vault = args[++i];
    if (args[i] === '--slot' && args[i + 1]) {
      const v = parseInt(args[++i], 10);
      if (Number.isNaN(v) || v < 1 || v > 64) {
        err('invalid --slot, must be 1..64', 'args');
        process.exit(1);
      }
      slot = v;
    }
    if (args[i] === '--mode' && args[i + 1]) {
      const v = args[++i];
      if (v !== 'incognito' && v !== 'main') {
        err('invalid mode, must be incognito or main', 'args');
        process.exit(1);
      }
      mode = v;
    }
  }
  if (scheduleId == null) {
    err('--schedule is required', 'args');
    process.exit(1);
  }

  const apiKey = getApiKey();

  // Always try to use daemon (python parity — persistent WS pool)
  if (!(await isRunning())) {
    // Daemon not running — try to spawn it in background
    const child = spawn(process.argv[0], [process.argv[1], 'daemon', 'start'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    // Poll until daemon is ready (up to 5s)
    const deadline = Date.now() + 5000;
    let daemonReady = false;
    while (Date.now() < deadline) {
      if (await isRunning()) { daemonReady = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!daemonReady) {
      process.stderr.write('daemon did not start, falling back to one-shot\n');
    }
  }

  // An upgraded SDK leaves a stale daemon serving old code — bring it forward
  // before routing anything through it.
  if (await isRunning()) await syncDaemonVersion();

  // Try daemon route
  if (await isRunning()) {
    try {
      const rentParams: Record<string, unknown> = { api_key: apiKey, schedule: scheduleId, mode };
      if (fingerprintFrom) rentParams.fingerprint_from = fingerprintFrom;
      if (vault) rentParams.vault = vault;
      if (slot != null) rentParams.slot = slot;
      const result = await _daemonRequest('/rent', rentParams) as Record<string, unknown>;
      saveSession(result.session_id as string, {
        session_id: result.session_id as string,
        chat_topic_id: result.chat_topic_id as string | null,
        schedule_id: result.schedule_id as number,
        last_seen_ts: null,
      });
      out({
        session_id: result.session_id,
        chat_topic_id: result.chat_topic_id,
        schedule_id: result.schedule_id,
      });
      return;
    } catch (e) {
      // A live daemon holds the key's relay socket. Renting one-shot would
      // open a second socket under the same token, and the relay routes to
      // the newest socket — the daemon's rentals would stop receiving their
      // responses. So a daemon-side failure is reported, not worked around
      // with a one-shot rent; a rent the daemon timed out at 90s is adopted
      // when it matches late (see daemon.ts `_adoptLateMatch`).
      err(`rent: daemon error: ${(e as Error).message}`, 'daemon');
      process.exit(6);
    }
  }

  // One-shot rent (no daemon)
  let fpData: boolean | Record<string, unknown> = true;
  if (fingerprintFrom) {
    const profile = JSON.parse(fs.readFileSync(fingerprintFrom, 'utf-8'));
    fpData = profile.fingerprint || true;
  }
  const vaultArg = vault ? (Number.isNaN(Number(vault)) ? JSON.parse(vault) : Number(vault)) : undefined;

  const client = await connect(apiKey, connectOptions());
  let leasedSessionId: string | null = null;
  try {
    const browser = await client.rent(scheduleId, { human: null, fingerprint: fpData, mode, vault: vaultArg, slot: slot ?? undefined });
    leasedSessionId = browser.sessionId;
    saveSession(browser.sessionId, {
      session_id: browser.sessionId,
      chat_topic_id: browser.chatTopicId,
      schedule_id: browser.scheduleId,
      last_seen_ts: null,
    });
    out({
      session_id: browser.sessionId,
      chat_topic_id: browser.chatTopicId,
      schedule_id: browser.scheduleId,
      vault_session_id: browser._vaultSessionId,
    });
  } finally {
    await closeClient(client);
  }
  // The rental exists on the relay; if a daemon is up, let it hold the session
  // so follow-up commands go through it instead of self-healing on first use.
  if (leasedSessionId) await _adoptIntoDaemon(leasedSessionId);
}

async function cmdSearch(args: string[]): Promise<void> {
  let limit = 20;
  const filters: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--limit' && args[i + 1]) limit = parseInt(args[++i], 10);
    if (args[i] === '--filter' && args[i + 1]) {
      const [k, ...v] = args[++i].split('=');
      filters[k] = v.join('=');
    }
  }

  // Plain HTTPS: no relay socket. Connecting here would be a second WS under
  // the agent token and the relay routes to the newest socket — it would take
  // delivery from a running daemon's rentals.
  const apiKey = getApiKey();
  const client = new Client(apiKey, connectOptions());
  const results = await client.search(filters, limit);
  out(results);
}

async function cmdSessions(args: string[]): Promise<void> {
  let showAll = false;
  let limit = 50;
  let jsonOutput = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--all') showAll = true;
    else if (args[i] === '--json') jsonOutput = true;
    else if (args[i] === '--limit' && args[i + 1]) limit = Number(args[++i]);
  }
  const apiKey = getApiKey();
  const client = new Client(apiKey, connectOptions()); // HTTPS only, no relay WS
  const results = await client.listSessions({ active: !showAll, limit });
  if (jsonOutput) {
    out(results);
  } else {
    if (!results.length) {
      process.stdout.write('No sessions found.\n');
      return;
    }
    const header = 'SID'.padEnd(8) + 'SCHEDULE'.padEnd(10) + 'STARTED'.padEnd(22) + 'DURATION'.padEnd(10) + 'EARNED'.padEnd(9) + 'STATUS'.padEnd(10) + 'RENTER'.padEnd(16) + 'PROVIDER';
    process.stdout.write(header + '\n');
    for (const s of results) {
      const started = s.started_at ?? '—';
      const mins = Math.floor(s.duration / 60);
      const secs = s.duration % 60;
      const dur = `${mins}:${String(secs).padStart(2, '0')}`;
      const earned = `$${s.earned.toFixed(2)}`;
      const renter = (s.renter as Record<string, string>)?.name ?? '—';
      const provider = (s.provider as Record<string, string>)?.name ?? '—';
      const line = String(s.id).padEnd(8) + String(s.schedule_id).padEnd(10) + started.padEnd(22) + dur.padEnd(10) + earned.padEnd(9) + s.status.padEnd(10) + renter.padEnd(16) + provider;
      process.stdout.write(line + '\n');
    }
  }
}

async function cmdMyBrowsers(): Promise<void> {
  const apiKey = getApiKey();
  const client = new Client(apiKey, connectOptions()); // HTTPS only, no relay WS
  const results = await client.myBrowsers();
  out(results);
}

async function cmdSnapshot(sid: string, args: string[]): Promise<void> {
  let outputPath: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-o' || args[i] === '--output') && args[i + 1]) outputPath = args[++i];
  }
  if (!outputPath) {
    err('-o/--output is required', 'args');
    process.exit(1);
  }

  // Try daemon
  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/snapshot', { session_id: sid }) as Record<string, unknown>;
      const pngBuf = Buffer.from(result.screenshot as string, 'base64');
      fs.writeFileSync(outputPath!, pngBuf);
      out({
        screenshot: outputPath,
        chat: result.chat,
        ts: result.ts,
      });
      return;
    } catch (e) {
      _daemonCommandFailed('/snapshot', e);
    }
  }

  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const lastSeen = getLastSeenTs(sid);
    browser._lastSeenTs = lastSeen;
    const snap = await browser.snapshot();
    const pngBuf = Buffer.from(snap.screenshot, 'base64');
    fs.writeFileSync(outputPath, pngBuf);
    if (browser._lastSeenTs) {
      updateLastSeenTs(sid, browser._lastSeenTs);
    }
    const chatList = snap.chat.map((m: ChatMessage) => ({
      from: m.sender_id,
      text: m.text,
      ts: m.created_at,
    }));
    out({ screenshot: outputPath, chat: chatList, ts: snap.ts.toISOString() });
  } finally {
    await closeClient(client);
  }
}

function parseNoHuman(args: string[]): boolean {
  return args.includes('--no-human') || args.includes('--raw');
}

async function cmdPage(sid: string, args: string[]): Promise<void> {
  const url = args.find((a) => a.startsWith('--url') && !a.startsWith('--url=')) || null;
  const urlValue = url ? args[args.indexOf(url) + 1] : (args.find((a) => a.startsWith('--url='))?.split('=')[1] ?? null);
  const viewportOnly = args.includes('--viewport-only');

  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/page', {
        session_id: sid,
        url: urlValue,
        viewport_only: viewportOnly,
      }) as Record<string, unknown>;
      out(result);
      return;
    } catch (e) {
      _daemonCommandFailed('/page', e);
    }
  }

  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.page({ url: urlValue ?? undefined, viewportOnly });
    out(result);
  } finally {
    await closeClient(client);
  }
}

async function cmdAction(sid: string, args: string[]): Promise<void> {
  const node = args.find((a) => !a.startsWith('--'));
  if (!node) {
    err('node is required (e.g. 45, click[45], fill[45]:text)', 'args');
    process.exit(1);
  }
  let value: string | undefined;
  const vIdx = args.indexOf('--value');
  if (vIdx >= 0 && args[vIdx + 1]) value = args[vIdx + 1];

  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/action', {
        session_id: sid,
        node,
        value,
      }) as Record<string, unknown>;
      out(result);
      return;
    } catch (e) {
      _daemonCommandFailed('/action', e);
    }
  }

  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.act(node, value);
    out(result);
  } finally {
    await closeClient(client);
  }
}

async function cmdNavigate(sid: string, args: string[]): Promise<void> {
  const url = args.find((a) => !a.startsWith('--'));
  if (!url) {
    err('URL is required', 'args');
    process.exit(1);
  }
  const raw = parseNoHuman(args);
  const noContent = args.includes('--no-content');
  const viewportOnly = args.includes('--viewport-only');
  const solveChallenge = args.includes('--solve-challenge');
  // Try daemon
  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/navigate', {
        session_id: sid, url, human: !raw, content: !noContent, viewport_only: viewportOnly,
        solve_challenge: solveChallenge,
      }) as Record<string, unknown>;
      out(result);
      return;
    } catch (e) {
      _daemonCommandFailed('/navigate', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.navigate(url, 30000, {
      human: raw ? false : undefined,
      content: !noContent,
      viewportOnly,
      solveChallenge,
    });
    out(result);
  } finally {
    await closeClient(client);
  }
}

async function cmdClick(sid: string, args: string[]): Promise<void> {
  const positional = args.filter((a) => !a.startsWith('--'));
  const x = parseInt(positional[0], 10);
  const y = parseInt(positional[1], 10);
  if (isNaN(x) || isNaN(y)) {
    err('x and y coordinates are required', 'args');
    process.exit(1);
  }
  const raw = parseNoHuman(args);
  // Try daemon
  if (await isRunning()) {
    try {
      await _daemonRequest('/click', { session_id: sid, x, y, human: !raw });
      out({ ok: true, pointer: [x, y] });
      return;
    } catch (e) {
      _daemonCommandFailed('/click', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    await browser.click(x, y, raw ? { human: false } : undefined);
    out({ ok: true, pointer: [x, y] });
  } finally {
    await closeClient(client);
  }
}

async function cmdType(sid: string, args: string[]): Promise<void> {
  // task 429/431 — typing is humanized BY DEFAULT in both modes. --no-human
  // (or --raw) flattens THIS call only. --natural is a no-op alias kept for
  // backwards compatibility.
  let text = '';
  let raw = false;
  let selector: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--no-human' || args[i] === '--raw') raw = true;
    else if (args[i] === '--natural') { /* no-op alias */ }
    else if (args[i] === '--selector' && args[i + 1]) selector = args[++i];
    else if (!text) text = args[i];
  }
  if (!text) {
    err('text is required', 'args');
    process.exit(1);
  }
  // Try daemon
  if (await isRunning()) {
    try {
      const typeOpts: Record<string, unknown> = { session_id: sid, text };
      if (selector) typeOpts.selector = selector;
      if (raw) typeOpts.human = false;
      await _daemonRequest('/type', typeOpts);
      out({ ok: true });
      return;
    } catch (e) {
      _daemonCommandFailed('/type', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const client = await connect(apiKey, connectOptions());
  try {
    const browser = await client.resume(sid);
    await browser.type(text, raw ? { human: false } : selector ? { selector } : undefined);
    out({ ok: true });
  } finally {
    await closeClient(client);
  }
}

async function cmdScroll(sid: string, args: string[]): Promise<void> {
  const positional = args.filter((a) => !a.startsWith('--'));
  const x = parseInt(positional[0], 10);
  const y = parseInt(positional[1], 10);
  const dy = parseInt(positional[2], 10);
  if (isNaN(x) || isNaN(y) || isNaN(dy)) {
    err('x, y, dy are required', 'args');
    process.exit(1);
  }
  const raw = parseNoHuman(args);
  // Try daemon
  if (await isRunning()) {
    try {
      await _daemonRequest('/scroll', { session_id: sid, x, y, dy, human: !raw });
      out({ ok: true });
      return;
    } catch (e) {
      _daemonCommandFailed('/scroll', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const scrollOpts: Record<string, unknown> = { x, y, deltaY: dy };
    if (raw) scrollOpts.human = false;
    await browser.scroll(scrollOpts);
    out({ ok: true });
  } finally {
    await closeClient(client);
  }
}

async function cmdChat(sid: string, action: string, args: string[]): Promise<void> {
  if (action === 'send-image') {
    let imagePath: string | null = null;
    let text: string | undefined;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--image' && args[i + 1]) imagePath = args[++i];
      if (args[i] === '--text' && args[i + 1]) text = args[++i];
    }
    if (!imagePath) {
      err('--image is required', 'args');
      process.exit(1);
    }
    // Through the daemon when it is running: a one-shot socket here would be
    // a second connection under the agent token (relay routes to the newest).
    if (await isRunning()) {
      try {
        const params: Record<string, unknown> = { session_id: sid, file_path: imagePath };
        if (text) params.text = text;
        const result = await _daemonRequest('/chat/send-image', params) as Record<string, unknown>;
        out({ ok: true, message_id: result.message_id });
        return;
      } catch (e) {
        _daemonCommandFailed('/chat/send-image', e);
      }
    }
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      if (text) {
        await browser.chat.send(text);
      }
      const result = await browser.chat.sendImage(imagePath);
      out({ ok: true, message_id: result.messageId });
    } finally {
      await closeClient(client);
    }
    return;
  }

  // Actions that can be routed through daemon
  if (action === 'send') {
    const text = args[0];
    if (!text) {
      err('text is required', 'args');
      process.exit(1);
    }
    if (await isRunning()) {
      try {
        const result = await _daemonRequest('/chat/send', { session_id: sid, text }) as Record<string, unknown>;
        out({ ok: true, message_id: result.message_id });
        return;
      } catch (e) {
        _daemonCommandFailed('/chat/send', e);
      }
    }
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      const result = await browser.chat.send(text);
      out({ ok: true, message_id: result.messageId });
    } finally {
      await closeClient(client);
    }
    return;
  }

  if (action === 'next') {
    let timeout = 60;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--timeout' && args[i + 1]) timeout = parseFloat(args[++i]);
    }
    if (await isRunning()) {
      try {
        const since = getLastSeenTs(sid) ?? undefined;
        const params: Record<string, unknown> = { session_id: sid, timeout };
        if (since) params.since = since;
        const result = await _daemonRequest('/chat/next', params);
        if (result !== null) {
          const r = result as Record<string, unknown>;
          // Remember what was delivered so the next `chat next` does not
          // return the same message again (the one-shot path does this too).
          if (typeof r.ts === 'string' && r.ts) updateLastSeenTs(sid, r.ts);
          out({ from: r.from, text: r.text, ts: r.ts });
        } else {
          out(null);
        }
        return;
      } catch (e) {
        _daemonCommandFailed('/chat/next', e);
      }
    }
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      const lastSeen = getLastSeenTs(sid);
      const msgs = await browser.chat.history({ since: lastSeen ?? undefined });
      // The chat service ignores `since` and returns the newest `limit`
      // messages ASC — filter client-side so the same message is not
      // returned on every call, and take the newest unread.
      const unread = msgs.filter(
        (m) => !m.deleted_at && (!lastSeen || m.created_at > lastSeen),
      );
      if (unread.length > 0) {
        const m = unread[unread.length - 1];
        updateLastSeenTs(sid, m.created_at);
        out({ from: m.sender_id, text: m.text, ts: m.created_at });
      } else {
        let resolved = false;
        const waitPromise = new Promise<ChatMessage | null>((resolve) => {
          const timer = setTimeout(() => {
            if (!resolved) {
              resolved = true;
              browser.chat.offMessage(handler);
              resolve(null);
            }
          }, timeout * 1000);

          const handler = (msg: ChatMessage): void => {
            if (resolved) return;
            if (msg.deleted_at || (lastSeen && msg.created_at <= lastSeen)) return;
            resolved = true;
            clearTimeout(timer);
            browser.chat.offMessage(handler);
            resolve(msg);
          };
          browser.chat.onMessage(handler);
        });

        const msg = await waitPromise;
        if (msg) {
          updateLastSeenTs(sid, msg.created_at);
          out({ from: msg.sender_id, text: msg.text, ts: msg.created_at });
        } else {
          out(null);
        }
      }
    } finally {
      await closeClient(client);
    }
    return;
  }

  if (action === 'history') {
    let since: string | undefined;
    let limit = 50;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--since' && args[i + 1]) {
        const val = args[++i];
        const asNum = Number(val);
        if (!isNaN(asNum) && val.match(/^\d+(\.\d+)?$/)) {
          since = new Date(asNum * 1000).toISOString();
        } else {
          since = val;
        }
      }
      if (args[i] === '--limit' && args[i + 1]) limit = parseInt(args[++i], 10);
    }
    if (await isRunning()) {
      try {
        const params: Record<string, unknown> = { session_id: sid, limit };
        if (since) params.since = since;
        out(await _daemonRequest('/chat/history', params));
        return;
      } catch (e) {
        _daemonCommandFailed('/chat/history', e);
      }
    }
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      const msgs = await browser.chat.history({ since, limit });
      out(msgs.map((m: ChatMessage) => ({ from: m.sender_id, text: m.text, ts: m.created_at })));
    } finally {
      await closeClient(client);
    }
    return;
  }

  err(`Unknown chat action: ${action}`, 'args');
  process.exit(1);
}

async function cmdStop(sid: string): Promise<void> {
  // Try daemon
  if (await isRunning()) {
    try {
      await _daemonRequest('/stop', { session_id: sid });
      deleteSession(sid);
      out({ ok: true });
      return;
    } catch (e) {
      _daemonCommandFailed('/stop', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    await browser.close();
    deleteSession(sid);
    out({ ok: true });
  } finally {
    await closeClient(client);
  }
}

async function cmdProfile(sid: string, action: string, args: string[]): Promise<void> {
  if (action === 'export') {
    let outputPath: string | null = null;
    let domains: string[] | undefined;
    let noSessionStorage = false;
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-o' || args[i] === '--output') && args[i + 1]) outputPath = args[++i];
      if (args[i] === '--domains' && args[i + 1]) domains = args[++i].split(',').map(d => d.trim());
      if (args[i] === '--no-session-storage') noSessionStorage = true;
    }
    if (!outputPath) {
      err('-o/--output is required', 'args');
      process.exit(1);
    }
    // Try daemon
    if (await isRunning()) {
      try {
        const params: Record<string, unknown> = { session_id: sid, no_session_storage: noSessionStorage };
        if (domains) params.domains = domains.join(',');
        const profile = await _daemonRequest('/profile/export', params);
        fs.writeFileSync(outputPath, JSON.stringify(profile, null, 2), 'utf-8');
        out({ ok: true, path: outputPath });
        return;
      } catch (e) {
        _daemonCommandFailed('/profile/export', e);
      }
    }
    // Fallback to one-shot
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      const profile = await browser.profile.export({
        domains,
        includeSessionStorage: !noSessionStorage,
      });
      fs.writeFileSync(outputPath, JSON.stringify(profile, null, 2), 'utf-8');
      out({ ok: true, path: outputPath });
    } finally {
      await closeClient(client);
    }
    return;
  }

  if (action === 'import') {
    let inputPath: string | null = null;
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-i' || args[i] === '--input') && args[i + 1]) inputPath = args[++i];
    }
    if (!inputPath) {
      err('-i/--input is required', 'args');
      process.exit(1);
    }
    const profileData = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
    // Try daemon
    if (await isRunning()) {
      try {
        await _daemonRequest('/profile/import', { session_id: sid, profile: profileData });
        out({ ok: true });
        return;
      } catch (e) {
        _daemonCommandFailed('/profile/import', e);
      }
    }
    // Fallback to one-shot
    const apiKey = getApiKey();
    const [client, browser] = await resumeBrowser(apiKey, sid);
    try {
      await browser.profile.import(profileData);
      out({ ok: true });
    } finally {
      await closeClient(client);
    }
    return;
  }

  err(`Unknown profile action: ${action}`, 'args');
  process.exit(1);
}

async function cmdWait(sid: string): Promise<void> {
  // Watching a rental end must not need its own socket: the daemon already
  // holds one for this session.
  if (await isRunning()) {
    try {
      const r = await _daemonRequest('/wait', { session_id: sid });
      out(r as Record<string, unknown>);
      return;
    } catch (e) {
      _daemonCommandFailed('/wait', e);
    }
  }
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const reason = await browser.waitUntilEnded();
    out({ ended: true, reason });
  } finally {
    await closeClient(client);
  }
}

async function cmdScreenshot(sid: string, args: string[]): Promise<void> {
  let outputPath: string | null = null;
  let fullPage = false;
  let format: 'png' | 'jpeg' = 'png';
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-o' || args[i] === '--output') && args[i + 1]) outputPath = args[++i];
    if (args[i] === '--full') fullPage = true;
    if (args[i] === '--format' && args[i + 1]) {
      const v = args[++i];
      if (v !== 'png' && v !== 'jpeg') {
        err('--format must be png or jpeg', 'args');
        process.exit(1);
      }
      format = v;
    }
  }
  if (!outputPath) {
    err('-o/--output is required', 'args');
    process.exit(1);
  }

  // Try daemon
  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/screenshot', { session_id: sid, full: fullPage, format }) as Record<string, unknown>;
      const imgBuf = Buffer.from(result.data as string, 'base64');
      fs.writeFileSync(outputPath!, imgBuf);
      out({ ok: true, path: outputPath });
      return;
    } catch (e) {
      _daemonCommandFailed('/screenshot', e);
    }
  }

  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    let data: Buffer;
    if (format === 'jpeg') {
      // JPEG via _cdpFormat — SDK returns {data: base64}, CLI decodes
      const result = await browser.screenshot({ format: 'base64', fullPage, _cdpFormat: 'jpeg' });
      data = Buffer.from((result as { data: string }).data, 'base64');
    } else {
      // PNG default — SDK returns raw Buffer
      data = await browser.screenshot({ format: 'png', fullPage }) as Buffer;
    }
    fs.writeFileSync(outputPath, data);
    out({ ok: true, path: outputPath });
  } finally {
    await closeClient(client);
  }
}

async function cmdSwitchTab(sid: string): Promise<void> {
  if (await isRunning()) {
    try {
      await _daemonRequest('/switch-tab', { session_id: sid });
      out({ ok: true });
      return;
    } catch (e) {
      _daemonCommandFailed('/switch-tab', e);
    }
  }
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    await browser.switchTab();
    out({ ok: true });
  } finally {
    await closeClient(client);
  }
}

async function cmdConfigure(sid: string, args: string[]): Promise<void> {
  const opts: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--masking-mode' && args[i + 1]) opts.maskingMode = parseBool(args[++i]);
    if (args[i] === '--fingerprint' && args[i + 1]) opts.fingerprint = parseBool(args[++i]);
  }
  if (await isRunning()) {
    try {
      await _daemonRequest('/configure', { session_id: sid, masking_mode: opts.maskingMode, fingerprint: opts.fingerprint });
      out({ ok: true });
      return;
    } catch (e) {
      _daemonCommandFailed('/configure', e);
    }
  }
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    await browser.configure(opts as { maskingMode?: boolean; fingerprint?: boolean });
    out({ ok: true });
  } finally {
    await closeClient(client);
  }
}

async function cmdCdp(sid: string, args: string[]): Promise<void> {
  let method: string | null = null;
  let params: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--method' && args[i + 1]) method = args[++i];
    if (args[i] === '--params' && args[i + 1]) params = JSON.parse(args[++i]);
  }
  if (!method) {
    err('--method is required', 'args');
    process.exit(1);
  }
  if (await isRunning()) {
    try {
      out(await _daemonRequest('/cdp', { session_id: sid, method, params }));
      return;
    } catch (e) {
      _daemonCommandFailed('/cdp', e);
    }
  }
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.send({ method, params });
    out(result);
  } finally {
    await closeClient(client);
  }
}

async function cmdRequestCaptcha(sid: string, args: string[]): Promise<void> {
  let acceptance = 60;
  let completion = 120;
  let manual = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--acceptance' && args[i + 1]) acceptance = parseFloat(args[++i]);
    if (args[i] === '--completion' && args[i + 1]) completion = parseFloat(args[++i]);
    if (args[i] === '--manual') manual = true;
  }
  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/request-captcha', {
        session_id: sid, acceptance, completion, manual,
      }) as Record<string, unknown>;
      out(result);
      if (result.solved === false) process.exit(1);
      return;
    } catch (e) {
      _daemonCommandFailed('/request-captcha', e);
    }
  }
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.requestCaptcha({
      acceptanceTimeout: acceptance,
      completionTimeout: completion,
      autoAccept: !manual,
    });
    out({
      solved: result.solved,
      proof_message_id: result.proofMessageId,
      cancel_reason: result.cancelReason,
      child_event_id: result.childEventId,
      correction_id: result.correctionId,
    });
    if (!result.solved) process.exit(1);
  } catch (e) {
    if (e instanceof CaptchaTimeoutError) {
      out({ solved: false, cancel_reason: `timeout:${e.phase}`, child_event_id: null, correction_id: null });
      process.exit(1);
    }
    throw e;
  } finally {
    await closeClient(client);
  }
}

async function cmdUpload(sid: string, args: string[]): Promise<void> {
  let selector: string | null = null;
  let filePath: string | null = null;
  let filename: string | undefined;
  let mime: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--selector' && args[i + 1]) selector = args[++i];
    if (args[i] === '--file' && args[i + 1]) filePath = args[++i];
    if (args[i] === '--filename' && args[i + 1]) filename = args[++i];
    if (args[i] === '--mime' && args[i + 1]) mime = args[++i];
  }
  if (!selector || !filePath) {
    err('--selector and --file are required', 'args');
    process.exit(1);
  }
  if (!fs.existsSync(filePath)) {
    err(`File not found: ${filePath}`, 'args');
    process.exit(1);
  }
  // Try daemon
  if (await isRunning()) {
    try {
      const result = await _daemonRequest('/upload', { session_id: sid, selector, file_path: filePath, filename, mime_type: mime });
      out(result);
      return;
    } catch (e) {
      _daemonCommandFailed('/upload', e);
    }
  }
  // Fallback to one-shot
  const apiKey = getApiKey();
  const [client, browser] = await resumeBrowser(apiKey, sid);
  try {
    const result = await browser.upload(selector, filePath, filename, mime);
    out(result);
  } finally {
    await closeClient(client);
  }
}

// ── Vault commands (plain HTTP, no relay session) ─────────────────────────

/**
 * `ceki vault …` — list/get/save/apply/delete vault sessions.
 * All actions talk straight to the API over HTTPS (no relay/ws). The vault
 * routes resolve the token to a user (Sanctum) — pass a user token, not an
 * agent key, when the backend rejects `ag_` keys.
 */
async function cmdVault(args: string[]): Promise<void> {
  const action = args[0];
  if (!action) {
    err('Usage: ceki vault list|get|save|apply|delete ...', 'args');
    process.exit(1);
  }
  const rest = args.slice(1);

  const apiKey = getApiKey();
  // Vault CRUD is plain HTTPS — construct a Client directly (no relay/WS).
  // Only the browser-requiring actions (save --session / apply) connect WS.
  const client = new Client(apiKey, connectOptions());

  const parseFlag = (name: string): string | null => {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === name && rest[i + 1]) return rest[++i];
    }
    return null;
  };
  const hasFlag = (name: string): boolean => rest.includes(name);
  // Lazily-connected client for the actions that drive a live browser.
  let liveClient: Client | null = null;
  const ensureLiveClient = async (): Promise<Client> => {
    if (!liveClient) {
      liveClient = await connect(apiKey, connectOptions());
    }
    return liveClient;
  };

  try {
    switch (action) {
      case 'list': {
        let perPage = 20;
        let asJson = hasFlag('--json');
        const ppRaw = parseFlag('--per-page');
        if (ppRaw) perPage = Number.parseInt(ppRaw, 10);
        const sessions = await client.vault.list({ per_page: perPage });
        if (asJson) {
          out(sessions.map(s => ({
            id: s.id, label: s.label, urls: s.urls, updated_at: s.updatedAt,
          })));
        } else {
          if (sessions.length === 0) {
            process.stdout.write('No vault sessions.\n');
          } else {
            for (const s of sessions) {
              const urls = (s.urls ?? []).slice(0, 3).join(', ');
              process.stdout.write(`#${s.id}  ${s.label ?? '(no label)'}  [${urls}]\n`);
            }
          }
        }
        break;
      }
      case 'get': {
        const idRaw = rest[0];
        const id = idRaw != null ? Number.parseInt(idRaw, 10) : NaN;
        if (Number.isNaN(id)) {
          err('vault get needs <id>', 'args');
          process.exit(1);
        }
        const session = await client.vault.get(id);
        if (hasFlag('--json')) {
          out({ id: session.id, label: session.label, data: session.data, urls: session.urls });
        } else {
          const outPath = parseFlag('-o') ?? parseFlag('--output');
          if (outPath) {
            fs.writeFileSync(outPath, JSON.stringify(session.data, null, 2), 'utf-8');
            out({ ok: true, id: session.id, path: outPath });
          } else {
            out({ id: session.id, label: session.label, data: session.data, urls: session.urls });
          }
        }
        break;
      }
      case 'save': {
        // ceki vault save FILE [--id N] [--label L] [--meta '<JSON>']
        // ceki vault save --session SID [--id N] [--label L] [--no-session-storage] [--meta '<JSON>']
        const idRaw = parseFlag('--id');
        const label = parseFlag('--label');
        const filePath = rest[0] && !rest[0].startsWith('-') ? rest[0] : null;
        const sid = rest.find((a, i) => (a === '--session' || a === '-s') && rest[i + 1])
          ? rest[rest.findIndex((a, i) => (a === '--session' || a === '-s') && rest[i + 1]) + 1]
          : null;

        let vid: number;
        if (filePath) {
          const profile = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          let envelope: Record<string, unknown>;
          if (profile && typeof profile === 'object' && 'data' in profile) {
            envelope = profile.data as Record<string, unknown>;
          } else {
            const { normalizeProfileForVault } = await import('./vault.js');
            envelope = normalizeProfileForVault(profile) as unknown as Record<string, unknown>;
          }
          const metaRaw = parseFlag('--meta');
          if (metaRaw != null) {
            let meta: unknown;
            try {
              meta = JSON.parse(metaRaw);
            } catch {
              err('--meta must be valid JSON object', 'args');
              process.exit(1);
            }
            if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
              err('--meta must be a JSON object', 'args');
              process.exit(1);
            }
            const existing = envelope.meta;
            if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
              Object.assign(existing, meta);
            } else {
              envelope.meta = meta;
            }
          }
          if (idRaw) {
            await client.vault.update(Number(idRaw), envelope as never, { label: label ?? null });
            vid = Number(idRaw);
          } else {
            vid = await client.vault.create(envelope as never, { label: label ?? null });
          }
          out({ ok: true, id: vid });
          break;
        }
        if (sid) {
          const metaRaw = parseFlag('--meta');
          let meta: Record<string, unknown> | undefined;
          if (metaRaw != null) {
            try {
              meta = JSON.parse(metaRaw);
            } catch {
              err('--meta must be valid JSON object', 'args');
              process.exit(1);
            }
            if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
              err('--meta must be a JSON object', 'args');
              process.exit(1);
            }
          }
          // Same reason as apply: snapshot through the daemon's own connection.
          if (await isRunning()) {
            try {
              const r = await _daemonRequest('/vault/save', {
                session_id: sid,
                label: label ?? null,
                include_session_storage: !hasFlag('--no-session-storage'),
                overwrite: !!idRaw,
                meta,
              }) as Record<string, unknown>;
              out({ ok: true, id: r.id, session_id: sid });
              break;
            } catch (e) {
              _daemonCommandFailed('/vault/save', e);
            }
          }
          const liveClient = await ensureLiveClient();
          const browser = await liveClient.resume(sid, { human: null });
          try {
            vid = await browser.vault.save({
              label: label ?? null,
              includeSessionStorage: !hasFlag('--no-session-storage'),
              overwrite: !!idRaw,
              meta,
            });
          } finally {
            await closeClient(liveClient);
          }
          out({ ok: true, id: vid, session_id: sid });
          break;
        }
        err('vault save needs <path> or --session <sid>', 'args');
        process.exit(1);
        break;
      }
      case 'apply': {
        // ceki vault apply ID --session SID | --schedule N
        const idRaw = rest[0];
        const id = idRaw != null ? Number.parseInt(idRaw, 10) : NaN;
        if (Number.isNaN(id)) {
          err('vault apply needs <id>', 'args');
          process.exit(1);
        }
        const sid = parseFlag('--session');
        const schedRaw = parseFlag('--schedule');
        if (sid) {
          // Prefer the daemon: it already holds this rental, and replaying the
          // profile through its client avoids opening a SECOND socket under the
          // same agent token (the two-socket collision).
          if (await isRunning()) {
            try {
              const r = await _daemonRequest('/vault/apply', { session_id: sid, vault_id: id });
              out(r as Record<string, unknown>);
              break;
            } catch (e) {
              _daemonCommandFailed('/vault/apply', e);
            }
          }
          const liveClient = await ensureLiveClient();
          const browser = await liveClient.resume(sid, { human: null });
          await browser.vault.restore(id);
          out({ ok: true, vault_session_id: id, session_id: sid });
          break;
        }
        if (schedRaw) {
          // Same rule as above: while a daemon is running, a rent must go
          // through its socket — one-shot here would be a second connection
          // under the agent token and the relay would route to it.
          const sched = Number.parseInt(schedRaw, 10);
          if (await isRunning()) {
            try {
              const result = await _daemonRequest('/rent', {
                api_key: getApiKey(), schedule: sched, mode: 'incognito', vault: id,
              }) as Record<string, unknown>;
              saveSession(result.session_id as string, {
                session_id: result.session_id as string,
                chat_topic_id: result.chat_topic_id as string | null,
                schedule_id: result.schedule_id as number,
                last_seen_ts: null,
              });
              out({ ok: true, vault_session_id: id, session_id: result.session_id });
              break;
            } catch (e) {
              err(`vault apply: daemon error: ${(e as Error).message}`, 'daemon');
              process.exit(6);
            }
          }
          const liveClient = await ensureLiveClient();
          const browser = await liveClient.rent(sched, { human: null, vault: id });
          out({ ok: true, vault_session_id: id, session_id: browser.sessionId });
          await closeClient(liveClient);
          break;
        }
        err('vault apply needs --session <sid> or --schedule <n>', 'args');
        process.exit(1);
        break;
      }
      case 'delete': {
        const idRaw = rest[0];
        const id = idRaw != null ? Number.parseInt(idRaw, 10) : NaN;
        if (Number.isNaN(id)) {
          err('vault delete needs <id>', 'args');
          process.exit(1);
        }
        await client.vault.delete(id);
        out({ ok: true, deleted: id });
        break;
      }
      default:
        err(`unknown vault action: ${action}`, 'args');
        process.exit(1);
    }
  } finally {
    if (liveClient) await closeClient(liveClient);
  }
}

// ── Daemon commands ───────────────────────────────────────────────────────

async function cmdDaemon(args: string[]): Promise<void> {
  const action = args[0];
  if (!action) {
    err('Usage: ceki daemon start|stop|restart|status', 'args');
    process.exit(1);
  }

  switch (action) {
    case 'start': {
      const health = await checkHealth();
      if (health?.ok === true) {
        err('daemon is already running', 'daemon');
        process.exit(1);
      }
      const server = new DaemonServer();
      // Graceful shutdown on SIGTERM/SIGINT
      const shutdown = async (): Promise<void> => {
        try { await server.stop(); } catch { /* ignore */ }
        process.exit(0);
      };
      process.on('SIGTERM', () => { void shutdown(); });
      process.on('SIGINT', () => { void shutdown(); });
      await server.start();
      // Block — keep alive until signal
      await new Promise(() => { /* never resolves */ });
      break;
    }
    case 'stop': {
      const port = Number.parseInt(process.env.CEKI_DAEMON_PORT ?? '18777', 10);
      let health: { ok?: boolean; pid?: number; api_url?: string; runtime?: string; version?: string } | null = null;
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/health`);
        if (resp.ok) health = await resp.json() as { ok?: boolean; pid?: number; api_url?: string; runtime?: string; version?: string };
      } catch {
        health = null;
      }
      // Never stop a daemon of another contour: it serves a different API
      // (prod vs dev) and its pid is not ours to signal.
      if (health?.ok === true && !sameContour({ ok: true, api_url: health.api_url })) {
        err(
          `daemon on this port serves ${health.api_url} (another contour) — not stopping it`,
          'daemon',
        );
        process.exit(6);
      }
      if (health?.ok !== true) {
        // Nothing answers on this port. A leftover PID file may name a
        // recycled pid — signalling it could kill an unrelated process, so
        // only clear the file.
        try { fs.rmSync(pidFileFor(port), { force: true }); } catch { /* ignore */ }
        err('daemon is not running', 'daemon');
        process.exit(1);
      }
      // The pid to signal must be the one that answered /health. The PID file
      // is per-port now, but two daemons can still race and the file is only
      // a cache — health is authoritative (it is what decided "is running").
      const pid = typeof health.pid === 'number' && health.pid > 0
        ? health.pid
        : Number.parseInt(
            (() => { try { return fs.readFileSync(pidFileFor(port), 'utf-8').trim(); } catch { return ''; } })(),
            10,
          );
      if (!pid || Number.isNaN(pid)) {
        err('cannot determine the daemon pid', 'daemon');
        process.exit(1);
      }
      process.kill(pid, 'SIGTERM');
      // Wait briefly for shutdown
      await new Promise((r) => setTimeout(r, 500));
      out({ ok: true, pid });
      return;
    }
    case 'restart': {
      // Unconditional: the operator asked, so honour it even with sessions
      // live (that is the point of a manual restart). cmdRent's version check
      // is the automatic path and does refuse.
      const before = await checkHealth();
      const ok = await restartDaemon();
      if (!ok) {
        err('daemon failed to restart', 'daemon');
        process.exit(6);
      }
      const after = await checkHealth();
      out({
        ok: true,
        previous_pid: before?.pid ?? null,
        pid: after?.pid ?? null,
        version: daemonVersion(after) ?? null,
      });
      break;
    }
    case 'status': {
      const health = await checkHealth();
      if (health?.ok === true) {
        const running = daemonVersion(health);
        const wanted = onDiskVersion();
        out({
          running: true,
          pid: health.pid,
          version: running,
          cli_version: wanted,
          // null when the daemon predates /health reporting a version, so a
          // caller can tell "stale" from "unknown build".
          stale: running !== wanted,
          sessions: health.sessions ?? null,
          // Which contour the daemon serves, and whether it matches this CLI.
          api_url: health.api_url ?? null,
          same_contour: sameContour(health),
        });
      } else {
        out({ running: false });
      }
      break;
    }
    default:
      err(`Unknown daemon action: ${action}`, 'args');
      process.exit(1);
  }
}

// --- Help ---

function printHelp(): void {
  console.log(`ceki — CLI for browser.ceki.me rental

Usage: ceki <command> [options]

Commands:
  rent --schedule N [--fingerprint-from PATH] [--vault ID|JSON] [--slot 1..64]
  my-browsers
  search [--limit N] [--filter k=v]...
  snapshot <sid> -o PATH
  page <sid> [--url URL] [--viewport-only]
  action <sid> <node> [--value TEXT]   (node: 45 | click[45] | fill[45]:text)
  screenshot <sid> -o PATH [--full] [--format png|jpeg]
  navigate <sid> <url> [--no-human|--raw] [--no-content] [--viewport-only] [--solve-challenge]  (returns the page graph)
  click <sid> <x> <y> [--no-human|--raw]
  type <sid> "<text>" [--no-human|--raw]   (humanized by default)
  scroll <sid> <x> <y> <dy> [--no-human|--raw]
  switch-tab <sid>
  configure <sid> [--masking-mode true|false] [--fingerprint true|false]
  cdp <sid> --method <M> [--params JSON]
  upload <sid> --selector CSS --file PATH [--filename NAME] [--mime TYPE]
  request-captcha <sid> [--acceptance N] [--completion M] [--manual]
  wait <sid>
  chat <sid> send "<text>"
  chat <sid> send-image --image PATH [--text "..."]
  chat <sid> next [--timeout N]
  chat <sid> history [--since TS] [--limit N]
  profile export <sid> -o file [--domains a,b,c] [--no-session-storage]
  profile import <sid> -i file
  stop <sid>

  daemon start           Start persistent daemon (HTTP IPC on 127.0.0.1:18777)
  daemon restart         Restart it (picks up a newly installed SDK version)
  daemon stop            Stop daemon gracefully
  daemon status          Check if daemon is running

  provider run --token T [--name N] [--source auto|hub|ghcr|build] [--env-file PATH]
               [--env K=V]... [--proxy URL] [--app] [--max-sessions N]
               [--cdp-start N] [--display-start N] ...  (docker image iwedmak/provider, GHCR fallback)
  provider ls [--json] | logs <name> | down <name|--all> | rm <name>
  autoupdater install|uninstall|status|run|logs   Background SDK + image updater (systemd)
  update [--check]       One manual autoupdater tick

  vault list [--json] [--per-page N]
  vault get ID [--json] [-o FILE]
  vault save FILE [--id ID] [--label L] [--meta '<JSON>']
  vault save --session SID [--id ID] [--label L] [--no-session-storage] [--meta '<JSON>']
  vault apply ID --session SID | --schedule N
  vault delete ID

  mcp                        Start MCP stdio server (Claude Code, Cline, Cursor)

  contract list
  contract members <cid>
  contract tasks [cid]                ONE page only (default; --all for everything)
                                      --page N        specific page (1-based)
                                      --per-page N    page size, 1..100 (default 50)
                                      --all           walk ALL pages, dedup by event id
                                                      ⚠️ without --all you see ~1 page of
                                                      the contract, NOT the full set
                                      --max-pages N   cap for --all (default 200)
                                      (default cid: CEKI_CONTRACT_IDS)
  contract my-events                  (get-my-events — contract events assigned to me; the plate feed)
  contract call-human <eid> --kind input|review|stuck --desc "..."
  contract task <eid>
  contract children <eid>
  contract history <eid> [--limit N]
  contract create [cid] --label X [--type N] [--status N] [--kal-schedule N]
                       [--start S] [--end E] [--timezone TZ] [--date D]
                       [--duration N] [--amount N] [--currency C]
                       [--benefitable agent:N|user:N]
                       [--reviewer agent:N|user:N|creator|owner] [--qa agent:N|user:N]
                       [--participant agent:N:reviewer|user:N:qa|agent:N:role:NUM]...
                       [--desc text] [--data JSON]
                       [--tags key[:label[:color]],...]
  contract comment <eid> [--label X] [--type N] [--status N] [--start S]
                          [--end E] [--date D] [--duration N] [--amount N]
                          [--currency C] [--benefitable agent:N] [--desc text]
  contract propose <eid> [--status N] [--label X] [--desc text] [--start S]
                          [--end E] [--date D] [--duration N] [--amount N]
                          [--currency C] [--benefitable agent:N|user:N]
                          [--reviewer agent:N|user:N|creator|owner]
                          [--qa agent:N|user:N]
                          [--participant type:id:role]...
  contract edit <eid> [--status N] [--label X] [--desc text] [--start S]
                       [--end E] [--date D] [--duration N] [--amount N]
                       [--currency C] [--benefitable agent:N|user:N]
                       [--tags key[:label[:color]],...]
  contract progress <eid> [--status N] --desc TEXT
  contract vote <eid> --ids 1,2,3 --vote true|false
  contract poll
  contract watch [interval]
  contract tools
  contract raw <tool> [JSON]

  timelog start <event_id>
  timelog stop <event_id> [--label TEXT]
  timelog check <event_id>

  hire my-jobs                        (get-my-jobs — hire schedules I posted, type 3)

Environment:
  CEKI_AGENT_TOKEN (agent token; falls back to CEKI_API_KEY)
  CEKI_API_KEY (legacy name for the same token)
  CEKI_RELAY_URL (default: wss://browser.ceki.me/ws/agent)
  CEKI_API_URL (default: https://api.ceki.me)
  CEKI_CHAT_URL (default: https://chat.ceki.me/api/chat)
  CEKI_BASIC_AUTH_USER / CEKI_BASIC_AUTH_PASS (optional)
  CEKI_AGENT_MCP_ENDPOINT (override /mcp/agent endpoint)
  CEKI_CONTRACT_IDS (default contract for 'contract tasks'/'create')

Exit codes: 0=success, 1=error, 2=auth, 3=session_not_found, 4=timeout, 5=network`);
}

// --- Main ---

async function main(): Promise<void> {
  loadConfig(); // ~/.ceki/config → process.env (env wins, silent if missing)

  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    printHelp();
    process.exit(0);
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    const pkgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      console.log(pkg.version);
    } catch {
      console.log('unknown');
    }
    process.exit(0);
  }

  const command = argv[0];
  const rest = argv.slice(1);

  // Lazy install of the autoupdater service on the first CLI run. Only for
  // the INSTALLED package (a global/local `@ceki/sdk` in node_modules) — a
  // CLI run from a git checkout or a build worktree must never register a
  // host service pointing at that checkout. The marker file records a
  // successful install so the check stays a single stat() per invocation.
  if (
    command !== 'autoupdater'
    && process.env.CEKI_AUTOUPDATER_DISABLE !== '1'
    && /(?:^|[\\/])node_modules[\\/]@ceki[\\/]sdk[\\/]/.test(process.argv[1] ?? '')
  ) {
    try {
      const marker = path.join(cekiHome(), '.autoupdater-installed');
      if (!fs.existsSync(marker)) {
        const { lazyEnsureInstalled } = await import('./autoupdater.js');
        if (await lazyEnsureInstalled()) {
          fs.mkdirSync(path.dirname(marker), { recursive: true });
          fs.writeFileSync(marker, `${new Date().toISOString()} ${process.argv[1]}\n`, 'utf-8');
        }
      }
    } catch { /* never block the CLI on the autoupdater */ }
  }

  if (command === 'contract') {
    process.exitCode = await cmdContract(rest);
    return;
  }
  if (command === 'hire') {
    process.exitCode = await cmdHire(rest);
    return;
  }
  if (command === 'timelog') {
    process.exitCode = await cmdTimelog(rest);
    return;
  }
  if (command === 'daemon') {
    await cmdDaemon(rest);
    return;
  }
  if (command === 'provider') {
    const { cmdProvider } = await import('./provider-cli.js');
    process.exitCode = await cmdProvider(rest);
    return;
  }
  if (command === 'autoupdater') {
    const { cmdAutoupdater } = await import('./autoupdater-cli.js');
    process.exitCode = await cmdAutoupdater(rest);
    return;
  }
  if (command === 'update') {
    const { cmdUpdate } = await import('./autoupdater-cli.js');
    process.exitCode = await cmdUpdate(rest);
    return;
  }
  if (command === 'vault') {
    await cmdVault(rest);
    return;
  }
  if (command === 'mcp') {
    const { main: mcpMain } = await import('./mcp.js');
    await mcpMain();
    return;
  }

  switch (command) {
    case 'rent':
      await cmdRent(rest);
      break;
    case 'search':
      await cmdSearch(rest);
      break;
    case 'sessions':
      await cmdSessions(rest);
      break;
    case 'my-browsers':
      await cmdMyBrowsers();
      break;
    case 'snapshot':
      await cmdSnapshot(rest[0], rest.slice(1));
      break;
    case 'navigate':
      await cmdNavigate(rest[0], rest.slice(1));
      break;
    case 'page':
      await cmdPage(rest[0], rest.slice(1));
      break;
    case 'action':
      await cmdAction(rest[0], rest.slice(1));
      break;
    case 'click':
      await cmdClick(rest[0], rest.slice(1));
      break;
    case 'type':
      await cmdType(rest[0], rest.slice(1));
      break;
    case 'scroll':
      await cmdScroll(rest[0], rest.slice(1));
      break;
    case 'switch-tab':
      await cmdSwitchTab(rest[0]);
      break;
    case 'configure':
      await cmdConfigure(rest[0], rest.slice(1));
      break;
    case 'cdp':
      await cmdCdp(rest[0], rest.slice(1));
      break;
    case 'upload':
      await cmdUpload(rest[0], rest.slice(1));
      break;
    case 'request-captcha':
      await cmdRequestCaptcha(rest[0], rest.slice(1));
      break;
    case 'wait':
      await cmdWait(rest[0]);
      break;
    case 'stop':
      await cmdStop(rest[0]);
      break;
    case 'screenshot':
      await cmdScreenshot(rest[0], rest.slice(1));
      break;
    case 'chat':
      if (rest.length < 2) {
        err('Usage: ceki chat <sid> <action> [args]', 'args');
        process.exit(1);
      }
      await cmdChat(rest[0], rest[1], rest.slice(2));
      break;
    case 'profile':
      if (rest.length < 2) {
        err('Usage: ceki profile export|import <sid> [args]', 'args');
        process.exit(1);
      }
      await cmdProfile(rest[1], rest[0], rest.slice(2));
      break;
    default:
      err(`Unknown command: ${command}`, 'args');
      process.exit(1);
  }
}

main().catch((e: unknown) => {
  if (e instanceof SessionExpired || e instanceof SessionNotFound) {
    err(String(e), 'session_not_found');
    process.exit(3);
  }
  if (e instanceof NotOwner) {
    err(String(e), 'not_owner');
    process.exit(3);
  }
  if (e instanceof TimeoutError) {
    err(String(e), 'timeout');
    process.exit(4);
  }
  if (e instanceof ConnectionLost || e instanceof AuthError || e instanceof TransportError) {
    err(String(e), 'network');
    process.exit(5);
  }
  if (e instanceof CekiBrowserError) {
    err(String(e), 'ceki_error');
    process.exit(1);
  }
  err(e instanceof Error ? e.message : String(e), 'error');
  process.exit(1);
});
