import WebSocket from 'ws';
import { resolveConfig } from './config.js';
import {
  CekiBrowserError,
  AuthError,
  SessionNotFound,
  SessionExpired,
  NotOwner,
  TimeoutError,
  SessionEnded,
  InsufficientFunds,
  RateLimitExceeded,
  ConnectionLost,
  ProviderOffline,
  CdpUnrecoverable,
  TransportError,
  SubscriptionRentError,
} from './errors.js';
import { Browser } from './browser.js';
import { Humanizer } from './humanize/humanizer.js';
import { HumanProfile } from './humanize/profile.js';
import { WebRTCTransport } from './webrtc.js';
import { ClientVault } from './vault.js';
import type { RTCIceServer } from './webrtc.js';
import type { ConnectOptions, BrowserOption, JoinSessionOptions, Match, RentOptions, SessionInfo, SubscriptionInfo } from './types.js';

const BACKOFF_SCHEDULE = [1, 2, 4, 8, 16, 32, 60];
const MAX_RECONNECT_ATTEMPTS = 10;
const PING_INTERVAL = 30000;
const PONG_TIMEOUT = 90000;

// P2P cold-start retry budget. A freshly matched provider is often still
// booting (proxy/fingerprint/Chrome/extension) and the relay buffers our
// webrtc.offer until the extension connects (~15-20s in dev). A single fixed
// 15s wait < cold start made P2P silently fall back to WS every time. We now
// retry the offer→DC handshake every RETRY_STEP_MS up to P2P_RETRY_TOTAL_MS.
const P2P_RETRY_STEP_MS = 15000;
const P2P_RETRY_TOTAL_MS = 90000;

// Re-arming P2P for a live session. A data channel can die mid-rent (provider
// restart, ICE renegotiation); the session is then stuck on the WS path — slow,
// and the path that breaks whenever a second socket appears. Giving up on P2P
// must be bounded: a provider that cannot do P2P at all would otherwise be
// re-tried for the whole rental. The periodic re-check while on WS is what
// makes "fallback" a fallback instead of a verdict.
const P2P_MAX_RETRIES_PER_SESSION = 5;
const P2P_RETRY_COOLDOWN_MS = 20000;
export const P2P_RECHECK_INTERVAL_MS = 60000;

interface PendingRent {
  scheduleId: number;
  eventId: string | null;
  resolve: (match: Match) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  opts?: RentOptions;
}

/**
 * Find the pending rent a relay message belongs to.
 *
 * Order matters: an `event_id` that the relay bound to a *different* schedule
 * means the `rent_pending` frames arrived out of order (the relay handles
 * rents asynchronously) and the binding is crossed — trust `schedule_id` over
 * it. Otherwise the eventId is authoritative, then the schedule (oldest
 * pending first: two workers may rent the same schedule concurrently, the
 * idempotent resume answers both with the same session).
 */
function _matchPendingRent(
  pendings: PendingRent[],
  eventId: string,
  scheduleId: number,
): number {
  const byEvent = eventId ? pendings.findIndex((p) => p.eventId === eventId) : -1;
  if (byEvent >= 0 && (!scheduleId || pendings[byEvent].scheduleId === scheduleId)) return byEvent;
  const bySchedule = scheduleId ? pendings.findIndex((p) => p.scheduleId === scheduleId) : -1;
  if (bySchedule >= 0) return bySchedule;
  return byEvent;
}

interface PendingResume {
  sessionId: string;
  resolve: (match: Match) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  opts?: RentOptions;
}

interface PendingAttach {
  scheduleId: number;
  resolve: (match: Match) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  opts?: RentOptions;
}

interface PendingJoin {
  sessionId: string;
  resolve: (match: Match) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  opts?: JoinSessionOptions;
}

export class Client {
  /** @internal */ _apiKey: string;
  /** @internal */ _chatUrl: string;
  /** @internal */ _basicAuth: [string, string] | undefined;
  /** @internal */ _activeBrowsers: Map<string, Browser> = new Map();
  /**
   * @internal One WebRTC transport PER SESSION.
   *
   * A rental is per session (`session_id`), so the data channel is too: one
   * client may hold several rentals at the same time (three browsers, or two
   * slots of one browser plus another browser), and each has its own provider
   * peer and its own ceki-cmd channel. A single shared transport meant the
   * first rent got P2P and every later one silently stayed on the WS path —
   * slower, and the path that broke whenever a second socket appeared.
   */
  /**
   * @internal Callbacks for a relay `match` that arrives when no rent call is
   * waiting for it (the caller gave up after the 90s rent timeout). The
   * session exists on the relay and will bill; a long-lived holder such as
   * the daemon uses this to register it instead of leaving it unowned.
   */
  private _lateMatchHandlers: Array<(match: Match) => void> = [];
  /** @internal */ _p2pSessions: Map<string, WebRTCTransport> = new Map();
  /** @internal Initialization locks, one per session. */
  private _p2pInitializing: Set<string> = new Set();
  /**
   * @internal Retry state per session: how many P2P attempts already failed
   * without a working channel, and whether a session has given up on P2P.
   */
  private _p2pAttempts: Map<string, number> = new Map();
  private _p2pGaveUp: Set<string> = new Set();
  /** @internal Last transport handed to each session (public accessor below). */
  private _p2pLast: Map<string, WebRTCTransport> = new Map();
  /** @internal — HTTP vault surface, plain fetch (no relay) */
  readonly vault: ClientVault;

  /**
   * @internal Transport a session should use right now.
   *
   * The live one while its data channel is open (or its peer is connected),
   * otherwise the last attempt for that session so `browser.send()` can learn
   * the DC is cold and fall back to WS on its own. Undefined means P2P was
   * never attempted for this session.
   */
  /** @internal */
  p2pFor(sessionId: string): WebRTCTransport | null {
    const live = this._p2pSessions.get(sessionId);
    if (live) return live;
    return this._p2pLast.get(sessionId) ?? null;
  }

  /** @internal Number of sessions currently on a live P2P transport. */
  /** @internal */
  get p2pSessionCount(): number {
    return this._p2pSessions.size;
  }

  /**
   * @internal Whether this client's signaling socket can carry a message now.
   *
   * A cached client outlives its socket: after a reconnect gives up, or after
   * `disconnect()`, the instance stays alive with `_ws` closed. Callers that
   * reuse clients (the daemon) must be able to tell a live one from a husk
   * instead of reading private fields.
   */
  /** @internal */
  get isConnected(): boolean {
    return !this._closed && this._ws !== null && this._ws.readyState === WebSocket.OPEN;
  }

  /**
   * @internal Give this session another go at a P2P channel.
   *
   * A data channel that failed mid-rent left the session on the WS path for
   * the rest of its life, and `_p2pFallback` is permanent by design — only a
   * reconnect cleared them. Both are re-armed here, bounded by
   * `P2P_MAX_RETRIES_PER_SESSION` so a provider that simply cannot do P2P is
   * not hammered for the whole rental.
   */
  /** @internal */
  _retryP2p(sessionId: string, reason: string): void {
    if (!this._p2pEnabled || !this._activeBrowsers.has(sessionId)) return;
    if (this._p2pGaveUp.has(sessionId)) return;
    if (this._p2pSessions.has(sessionId)) return; // already has a live channel

    const attempts = (this._p2pAttempts.get(sessionId) ?? 0) + 1;
    if (attempts > P2P_MAX_RETRIES_PER_SESSION) {
      this._p2pGaveUp.add(sessionId);
      console.warn(`p2p: giving up on session ${sessionId} after ${attempts - 1} attempts (${reason}) — staying on WS`);
      return;
    }
    this._p2pAttempts.set(sessionId, attempts);

    const browser = this._activeBrowsers.get(sessionId);
    if (browser) browser._p2pFallback = false;
    this._p2pLast.delete(sessionId);
    console.warn(`p2p: retry ${attempts}/${P2P_MAX_RETRIES_PER_SESSION} for session ${sessionId} (${reason})`);
    this._initP2P(sessionId).catch(() => {});
  }

  /** @internal */
  onLateMatch(cb: (match: Match) => void): void {
    this._lateMatchHandlers.push(cb);
  }

  /** @internal */
  private _dropP2p(sessionId: string, close = true): void {
    const t = this._p2pSessions.get(sessionId);
    if (!t) return;
    this._p2pSessions.delete(sessionId);
    if (close) t.close().catch(() => {});
  }

  private _ws: WebSocket | null = null;
  /** @internal */ _apiUrl: string;
  private _relayUrl: string;
  private _reconnect: boolean;
  private _reconnectAttempt = 0;
  private _reconnecting = false;
  private _closed = false;

  private _pingTimer: ReturnType<typeof setInterval> | null = null;
  private _p2pRecheckTimer: ReturnType<typeof setInterval> | null = null;
  private _pongTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastPongAt = 0;

  /**
   * Pending rents, one entry per in-flight `rent()` call, oldest first.
   *
   * A Map keyed by `rent:<scheduleId>` lost a caller whenever two rents for
   * the same schedule ran at once (the idempotent resume makes that a normal
   * case): the second `set` overwrote the first pending and its promise hung
   * until the 90s timeout. A list keeps every caller and lets a match/error
   * resolve exactly one of them.
   */
  private _pendingRents: PendingRent[] = [];
  private _pendingResumes: Map<string, PendingResume> = new Map(); // keyed by sessionId
  private _pendingAttaches: Map<number, PendingAttach> = new Map(); // keyed by scheduleId
  private _pendingJoins: Map<string, PendingJoin> = new Map(); // keyed by sessionId

  private _connectResolve: (() => void) | null = null;
  private _connectReject: ((err: Error) => void) | null = null;

  // P2P WebRTC transport (primary, WS = fallback)
  private _p2pEnabled: boolean;
  // ICE servers discovered from webrtc.answer (set by relay)
  private _p2pIceServers: RTCIceServer[] | null = null;
  private _p2pReady = false;
  private _resolveP2pReady: (() => void) | null = null;
  private _p2pReadyPromise: Promise<void> = Promise.resolve();

  constructor(apiKey: string, opts?: Partial<ConnectOptions>) {
    const cfg = resolveConfig(opts);
    this._apiKey = apiKey;
    this._apiUrl = cfg.apiUrl;
    this._relayUrl = cfg.relayUrl;
    this._chatUrl = cfg.chatUrl;
    this._basicAuth = cfg.basicAuth;
    this._reconnect = cfg.reconnect;
    this._p2pEnabled = !(
      typeof process !== 'undefined'
      && process.env.CEKI_FORCE_WS
      && ['1', 'true', 'yes'].includes(process.env.CEKI_FORCE_WS.toLowerCase())
    );
    this._p2pReady = !this._p2pEnabled;
    this._p2pReadyPromise = new Promise<void>((resolve) => {
      this._resolveP2pReady = resolve;
    });
    this.vault = new ClientVault(this);
  }

  /** Factory: create client and connect */
  static async create(apiKey: string, opts?: Partial<ConnectOptions>): Promise<Client> {
    const client = new Client(apiKey, opts);
    await client._connect();
    return client;
  }

  /** @internal */
  _wsSend(msg: Record<string, unknown>): void {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      throw new ConnectionLost('WebSocket not connected');
    }
    this._ws.send(JSON.stringify(msg));
  }

  /** @internal — Bearer (+ optional basic-auth) headers for plain REST calls. */
  private _apiHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this._apiKey}`,
    };
    if (this._basicAuth) {
      const raw = `${this._basicAuth[0]}:${this._basicAuth[1]}`;
      const enc = typeof Buffer !== 'undefined'
        ? Buffer.from(raw).toString('base64')
        : btoa(raw);
      headers['X-Basic-Auth'] = `Basic ${enc}`;
    }
    return headers;
  }

  /**
   * Resolve the currently free browser of a CloudBrowser subscription.
   *
   * `POST /api/sessions {subscription_id}` lets the backend pick a free browser
   * from the subscription's group (it applies the parallel limit, the geo
   * preference and the online check), creates a Pending session and returns
   * its `schedule_id`. The relay's rent schema still requires `browser_id`, so
   * that schedule is what we rent — with `subscription_id` forwarded alongside
   * it, which is what authorizes the (private) browser and reuses the Pending
   * session at $0/min.
   *
   * Every backend refusal is surfaced as a SubscriptionRentError carrying the
   * HTTP status and the machine-readable `code`, so callers can distinguish
   * "subscription is broken" (403) from "all browsers busy, retry" (409).
   * @internal
   */
  private async _resolveSubscriptionBrowser(subscriptionId: number): Promise<number> {
    const url = `${this._apiUrl}/api/sessions`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { ...this._apiHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription_id: subscriptionId, mode: 'incognito' }),
    });

    if (!resp.ok) {
      let message = `${resp.status} ${resp.statusText}`;
      let code: string | null = null;
      try {
        const body = await resp.json() as { message?: unknown; code?: unknown };
        if (typeof body?.message === 'string') message = body.message;
        if (typeof body?.code === 'string') code = body.code;
      } catch { /* non-JSON body — keep the HTTP status text */ }
      throw new SubscriptionRentError(message, resp.status, code);
    }

    const body = await resp.json() as { schedule_id?: unknown; joined?: unknown };
    const scheduleId = Number(body?.schedule_id);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      throw new SubscriptionRentError(
        `subscription rent: backend returned no schedule_id (${JSON.stringify(body)})`,
        resp.status,
      );
    }
    return scheduleId;
  }

  async search(
    filters?: Record<string, unknown>,
    limit?: number,
  ): Promise<BrowserOption[]> {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (filters) {
      for (const [key, value] of Object.entries(filters)) {
        if (value != null) params.set(key, String(value));
      }
    }

    const url = `${this._apiUrl}/api/browsers/search?${params.toString()}`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this._apiKey}`,
    };
    if (this._basicAuth) {
      const encoded = Buffer.from(`${this._basicAuth[0]}:${this._basicAuth[1]}`).toString('base64');
      headers['X-Basic-Auth'] = `Basic ${encoded}`;
    }

    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new TransportError(`Search request failed: ${resp.status} ${resp.statusText}`);
    }
    const body = await resp.json();
    const data = (body as Record<string, unknown>).data ?? body;
    return (Array.isArray(data) ? data : []) as BrowserOption[];
  }

  async listSessions(opts?: { active?: boolean; limit?: number }): Promise<SessionInfo[]> {
    const active = opts?.active ?? true;
    const limit = opts?.limit ?? 50;
    const params = new URLSearchParams({
      active: active ? '1' : '0',
      limit: String(limit),
    });
    const url = `${this._apiUrl}/api/agent/sessions?${params.toString()}`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this._apiKey}`,
    };
    if (this._basicAuth) {
      const encoded = Buffer.from(`${this._basicAuth[0]}:${this._basicAuth[1]}`).toString('base64');
      headers['X-Basic-Auth'] = `Basic ${encoded}`;
    }
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new TransportError(`listSessions request failed: ${resp.status} ${resp.statusText}`);
    }
    const body = await resp.json();
    const items = (body as Record<string, unknown>).data ?? body;
    return (Array.isArray(items) ? items : []) as SessionInfo[];
  }

  async myBrowsers(): Promise<BrowserOption[]> {
    const url = `${this._apiUrl}/api/agent/browsers`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this._apiKey}`,
    };
    if (this._basicAuth) {
      const encoded = Buffer.from(`${this._basicAuth[0]}:${this._basicAuth[1]}`).toString('base64');
      headers['X-Basic-Auth'] = `Basic ${encoded}`;
    }
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new TransportError(`myBrowsers request failed: ${resp.status} ${resp.statusText}`);
    }
    const body = await resp.json();
    const items = (body as Record<string, unknown>).browsers ?? (body as Record<string, unknown>).data ?? body;
    return (Array.isArray(items) ? items : []) as BrowserOption[];
  }

  /**
   * The owner's active paid CloudBrowser (type 3) subscriptions.
   *
   * `myBrowsers()` intentionally returns only the flat `data` array (backward
   * compatibility: it has always been `BrowserOption[]`), so the subscription
   * half of `/api/agent/browsers` is exposed here instead. Each entry carries
   * the group and its member browsers; pass `subscription_id` to `rent()` to
   * get a $0/min browser from that group.
   */
  async mySubscriptions(): Promise<SubscriptionInfo[]> {
    const url = `${this._apiUrl}/api/agent/browsers`;
    const headers = this._apiHeaders();
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new TransportError(`mySubscriptions request failed: ${resp.status} ${resp.statusText}`);
    }
    const body = await resp.json();
    const subs = (body as Record<string, unknown>).subscriptions;
    return (Array.isArray(subs) ? subs : []) as SubscriptionInfo[];
  }

  async rent(scheduleId: number | null, opts?: RentOptions): Promise<Browser> {
    const subscriptionId = opts?.subscriptionId;

    // CloudBrowser subscription rent. Browsers that belong to a subscription
    // group are flagged `private` on the backend, and a rent that cannot name
    // the subscription authorizing it is refused with 403 `browser_private` —
    // so the subscription_id has to travel in the rent message, not only in a
    // side REST call. The relay forwards it to `POST /api/sessions`, which
    // reuses the Pending session resolved here and tags rent_price=0.
    let resolvedScheduleId = scheduleId;
    if (subscriptionId != null) {
      if (resolvedScheduleId == null) {
        resolvedScheduleId = await this._resolveSubscriptionBrowser(subscriptionId);
      }
    } else if (resolvedScheduleId == null) {
      throw new CekiBrowserError('rent requires scheduleId or opts.subscriptionId');
    }

    const rentMsg: Record<string, unknown> = { type: 'rent', browser_id: resolvedScheduleId };
    if (opts?.mode) rentMsg.mode = opts.mode;
    if (opts?.pacingProfile) rentMsg.pacing_profile = opts.pacingProfile;
    if (opts?.slot != null) rentMsg.slot = opts.slot;
    // Subscription authorization — without it the backend refuses a private
    // browser of the group with 403 browser_private.
    if (subscriptionId != null) rentMsg.subscription_id = subscriptionId;

    // Register the pending BEFORE sending: the relay may answer while
    // `send` is still unwinding, and a message that finds no pending is lost
    // (the caller would wait out the whole 90s). Every caller gets its own
    // entry — two rents on one schedule must not overwrite each other.
    const pending: PendingRent = {
      scheduleId: resolvedScheduleId as number,
      eventId: null,
      opts,
      resolve: () => {},
      reject: () => {},
      timer: setTimeout(() => {}, 0),
    };
    const settled = new Promise<Match>((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
      pending.timer = setTimeout(() => {
        this._removePendingRent(pending);
        reject(new TimeoutError('Rent timed out after 90s'));
      }, 90000);
    });
    this._pendingRents.push(pending);
    try {
      this._wsSend(rentMsg);
    } catch (e) {
      this._removePendingRent(pending);
      clearTimeout(pending.timer);
      throw e;
    }

    // 1. Wait for match from relay
    const match = await settled;

    // 2. Init P2P from top-level (NOT the WS handler — see _onMatch note),
    //    then wait for the transport (up to the cold-start retry budget).
    await this._startP2PFor(String(match.session_id));

    // 3. Create and configure browser
    const humanizer = this._resolveHumanizer(opts);
    const browser = new Browser(this, match, humanizer);
    this._activeBrowsers.set(browser.sessionId, browser);

    let restoredVault = false;
    // Vault profile restore — do it first so the masking/fingerprint branches
    // below can't clobber a profile-supplied fingerprint. Profile cookies/
    // storage go through session.configure(profile=...) (Vault 3+ extension);
    // a raw envelope dict is applied as-is, an id is fetched and bound so a
    // later browser.vault.save() PUTs back onto it.
    if (opts?.vault != null) {
      try {
        await browser.vault.restore(opts.vault);
        restoredVault = true;
      } catch (err) {
        console.warn('vault: restore failed on rent', err);
      }
    }
    if (opts?.maskingMode) {
      browser.configure({ maskingMode: true }).catch(() => {});
    }
    if (opts?.fingerprint && !restoredVault) {
      browser.configure({ fingerprint: opts.fingerprint }).catch(() => {});
    }
    return browser;
  }

  async resume(sessionId: string, opts?: RentOptions): Promise<Browser> {
    return this._joinExisting('resume', sessionId, opts);
  }

  async join(scheduleId: number, opts?: RentOptions): Promise<Browser> {
    return this._joinExisting('attach', scheduleId, opts);
  }

  /**
   * Join an existing session by id as a controller (multi-renter join).
   *
   * This is the relay's `join` message — the flow a user circuit takes when
   * an invitation / "join" link points at a live session that is already
   * running. Unlike `resume()` (a holder reclaiming its own session) and
   * `join(scheduleId)` (`attach` by schedule), the caller here may be a
   * second renter of the same session, so the relay registers it in the
   * session's renter slot and answers `join_ok` with the session id.
   *
   * `join_ok` carries only the session id — the relay does not echo the
   * schedule/chat metadata on this path — so `opts.scheduleId` (when the
   * caller knows it) fills the Browser's schedule id; chat topic and provider
   * metadata are fetched separately by the caller (GET /api/sessions/{id}).
   */
  async joinSession(sessionId: string, opts?: JoinSessionOptions): Promise<Browser> {
    return this._joinSession(sessionId, opts);
  }

  private async _joinSession(sessionId: string, opts?: JoinSessionOptions): Promise<Browser> {
    const match = await new Promise<Match>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingJoins.delete(sessionId);
        reject(new TimeoutError('Join timed out after 20s'));
      }, 20000);

      this._pendingJoins.set(sessionId, { sessionId, resolve, reject, timer, opts });
      try {
        this._wsSend({ type: 'join', session_id: sessionId });
      } catch (e) {
        clearTimeout(timer);
        this._pendingJoins.delete(sessionId);
        reject(e as Error);
      }
    });

    await this._startP2PFor(String(match.session_id));

    const humanizer = this._resolveHumanizer(opts);
    const browser = new Browser(this, match, humanizer);
    this._activeBrowsers.set(browser.sessionId, browser);
    if (opts?.maskingMode) {
      browser.configure({ maskingMode: true }).catch(() => {});
    }
    if (opts?.fingerprint) {
      browser.configure({ fingerprint: opts.fingerprint }).catch(() => {});
    }
    return browser;
  }

  /**
   * Resume or attach to a session that already exists, then bring P2P up.
   *
   * Both paths used to skip P2P entirely: only `rent()` called `_initP2P`, so
   * a client that resumed a live session ran every CDP command over the relay
   * WS and never opened a data channel. That is the common case for a
   * long-lived holder — it resumes on start and reconnects after a drop — so
   * the fast path was in practice never taken.
   *
   * Beyond speed this is a correctness matter on the WS path: CDP responses
   * are routed by renter id through the relay's `renters` map, so a second
   * connection under the same agent token displaces the holder and its
   * responses stop being delivered. Over a data channel that map is not
   * involved at all.
   */
  private async _joinExisting(
    kind: 'resume' | 'attach',
    target: string | number,
    opts?: RentOptions,
  ): Promise<Browser> {
    const isResume = kind === 'resume';

    this._wsSend(
      isResume
        ? { type: 'resume', session_id: target }
        : { type: 'attach', schedule_id: target },
    );

    const match = await new Promise<Match>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (isResume) this._pendingResumes.delete(String(target));
        else this._pendingAttaches.delete(Number(target));
        reject(new TimeoutError(
          isResume ? 'Resume timed out after 10s' : 'Join timed out after 90s',
        ));
      }, isResume ? 10000 : 90000);

      const pending = { resolve, reject, timer, opts };
      if (isResume) {
        this._pendingResumes.set(String(target), { sessionId: String(target), ...pending });
      } else {
        this._pendingAttaches.set(Number(target), { scheduleId: Number(target), ...pending });
      }
    });

    await this._startP2PFor(String(match.session_id));

    const humanizer = this._resolveHumanizer(opts);
    const browser = new Browser(this, match, humanizer);
    this._activeBrowsers.set(browser.sessionId, browser);
    if (opts?.maskingMode) {
      browser.configure({ maskingMode: true }).catch(() => {});
    }
    if (opts?.fingerprint) {
      browser.configure({ fingerprint: opts.fingerprint }).catch(() => {});
    }
    return browser;
  }

  /**
   * Bring the P2P transport up for a session we now own, and wait for it.
   *
   * Must be called from the top-level API, never from the WS onmessage
   * handler: `_initP2P` creates the RTCPeerConnection and the offer, and doing
   * that inside the handler stalls `createOffer` so the offer never goes out
   * and the command channel never opens (see the `_onMatch` note).
   *
   * ICE servers are fetched first when the caller has not supplied them. TURN
   * is what makes P2P work across NAT — STUN-only candidates get filtered by
   * the extension and ICE never completes. The fetch is bounded (3s) and its
   * failure is not fatal: the offer still goes out on the default STUN config.
   */
  private async _startP2PFor(sessionId: string | null | undefined): Promise<void> {
    if (!this._p2pEnabled || !sessionId) return;
    const sid = String(sessionId);
    // Per session, not per client: a second rental must get its own attempt
    // even when the first one already has a live channel.
    if (this._p2pSessions.has(sid) || this._p2pLast.has(sid)) return;

    if (this._p2pIceServers === null) {
      const servers = await this._fetchIceServers();
      if (servers !== null) this._p2pIceServers = servers;
    }

    this._initP2P(sid).catch((err) => {
      console.warn('p2p: init failed after match:', err);
    });

    // Wait only for THIS session's channel — a sibling session's readiness
    // must not be reported as ours (it used to short-circuit on a shared flag).
    const deadline = Date.now() + P2P_RETRY_TOTAL_MS;
    while (Date.now() < deadline) {
      if (this._p2pSessions.has(sid)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    console.warn('p2p: transport not ready within ' + (P2P_RETRY_TOTAL_MS / 1000) + 's, CDP will use WS path');
  }

  async close(): Promise<void> {
    this._closed = true;

    // Close every P2P transport first, then browsers
    for (const transport of this._p2pSessions.values()) {
      await transport.close().catch(() => {});
    }
    this._p2pSessions.clear();
    this._p2pAttempts.clear();
    this._p2pGaveUp.clear();

    // Close all active browsers
    const closePromises: Promise<void>[] = [];
    for (const browser of this._activeBrowsers.values()) {
      closePromises.push(browser.close().catch(() => {}));
    }
    await Promise.allSettled(closePromises);

    // Reject pending rents
    this._rejectPending(new Error('Client closed'));

    this._stopHeartbeat();
    this._closeWs();
  }

  async disconnect(): Promise<void> {
    this._closed = true;
    // Close P2P transports (disconnect WS but keep session)
    for (const transport of this._p2pSessions.values()) {
      await transport.close().catch(() => {});
    }
    this._p2pSessions.clear();
    this._p2pAttempts.clear();
    this._p2pGaveUp.clear();
    this._activeBrowsers.clear();
    // Reject what is in flight instead of leaving callers hanging forever:
    // a rent/resume waiting on this socket will never be answered now. A
    // caller that wants to retry (the daemon's `_handleRent`) sees
    // ConnectionLost and starts a fresh client.
    this._rejectPending(new ConnectionLost('Client disconnected'));
    this._stopHeartbeat();
    this._closeWs();
  }

  /** Reject every in-flight rent/resume/attach and clear their timers. */
  private _rejectPending(err: Error): void {
    for (const pending of this._pendingRents) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pendingRents.length = 0;

    for (const pending of this._pendingResumes.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pendingResumes.clear();

    for (const pending of this._pendingAttaches.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pendingAttaches.clear();

    for (const pending of this._pendingJoins.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pendingJoins.clear();
  }

  // --- Private methods ---

  private async _connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this._connectResolve = resolve;
      this._connectReject = reject;
      this._openWs();
    });
  }

  private _openWs(): void {
    const protocols = [`bearer.${this._apiKey}`];
    this._ws = new WebSocket(this._relayUrl, protocols);

    this._ws.on('open', () => {
      this._reconnectAttempt = 0;
      this._reconnecting = false;
      this._lastPongAt = Date.now();
      this._startHeartbeat();
      this._startP2pRecheck();

      if (this._connectResolve) {
        this._connectResolve();
        this._connectResolve = null;
        this._connectReject = null;
      }
    });

    this._ws.on('message', (data: WebSocket.Data) => {
      this._handleMessage(data);
    });

    this._ws.on('close', (code: number, reason: Buffer) => {
      this._stopHeartbeat();
      const reasonStr = reason.toString();

      if (code === 4401 || code === 4403) {
        const err = new AuthError(reasonStr || `Auth failed (${code})`);
        if (this._connectReject) {
          this._connectReject(err);
          this._connectResolve = null;
          this._connectReject = null;
        }
        return;
      }

      if (!this._closed && this._reconnect) {
        this._scheduleReconnect();
      }
    });

    this._ws.on('error', (err: Error) => {
      if (this._connectReject) {
        this._connectReject(new TransportError(err.message));
        this._connectResolve = null;
        this._connectReject = null;
      }
    });
  }

  private _closeWs(): void {
    if (this._ws) {
      try {
        this._ws.removeAllListeners();
        this._ws.close();
      } catch {
        // ignore close errors
      }
      this._ws = null;
    }
  }

  private _scheduleReconnect(): void {
    if (this._closed || this._reconnecting) return;
    if (this._reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      // Every route to the browser is gone: the signaling socket could not be
      // restored and with it the P2P handshake, so nothing can be commanded
      // any more. A rental bills by the minute, so give up on the sessions
      // instead of leaving the caller to notice and stop them by hand.
      const err = new ConnectionLost('Max reconnection attempts exceeded');
      this._abandonSession('reconnect_exhausted');
      this._rejectAllPending(err);
      return;
    }

    this._reconnecting = true;
    const backoffIdx = Math.min(this._reconnectAttempt, BACKOFF_SCHEDULE.length - 1);
    const delay = BACKOFF_SCHEDULE[backoffIdx] * 1000;
    this._reconnectAttempt++;

    setTimeout(() => {
      if (this._closed) return;
      this._closeWs();
      this._connectResolve = () => {
        // After reconnect the old socket is gone from the relay's renter
        // registry, so every held session must be reclaimed before the grace
        // timer reaps it — otherwise commands keep going out while responses
        // have nowhere to land.
        for (const browser of this._activeBrowsers.values()) {
          this._wsSend({ type: 'resume', session_id: browser.sessionId });
        }
        // The P2P transport died with the socket: its DataChannel was bound to
        // the old signaling exchange. Rebuild it and clear the per-browser
        // WS-fallback flag, or the session stays on the slow WS path forever
        // (`_p2pFallback` is permanent by design).
        this._resumeP2pAfterReconnect();
      };
      this._connectReject = () => {
        // Reconnect failed, try again
        this._reconnecting = false;
        this._scheduleReconnect();
      };
      this._openWs();
    }, delay);
  }

  /**
   * Rebuild the P2P transport after a reconnect and re-arm WS fallback.
   *
   * The DataChannel belongs to the signaling exchange of the socket that died,
   * so it is unusable once the socket is replaced. Browsers that fell back to
   * WS (`_p2pFallback` is set permanently when a DC send fails) get one more
   * chance: with a fresh transport the DC may well open this time.
   */
  private _resumeP2pAfterReconnect(): void {
    if (!this._p2pEnabled) return;
    const sessionIds = [...this._activeBrowsers.keys()];
    if (sessionIds.length === 0) return;

    for (const [sid, transport] of [...this._p2pSessions]) {
      this._dropP2p(sid, false);
      transport.close().catch(() => {});
    }
    for (const browser of this._activeBrowsers.values()) {
      browser._p2pFallback = false;
    }
    this._p2pReady = false;
    for (const sid of sessionIds) {
      this._initP2P(sid).catch((err) => {
        console.warn('p2p: re-init after reconnect failed:', err);
      });
    }
  }

  /**
   * End every held rental because it can no longer be commanded.
   *
   * Called when both transports are gone (signaling socket unrecoverable and,
   * with it, P2P). Closing needs the relay or the backend, and the relay is the
   * thing that died — the backend `POST /api/sessions/:id/end` works over plain
   * HTTPS, so the rental stops billing even when the socket never comes back.
   * Local state is torn down either way: an unreachable session is not usable.
   */
  /** @internal Called by a Browser whose commands stopped being answered. */
  /** @internal */
  _abandonSession(reason: string, sessionId?: string): void {
    const sessionIds = sessionId ? [sessionId] : [...this._activeBrowsers.keys()];
    if (sessionIds.length === 0) return;
    console.warn(`client: giving up on ${sessionIds.length} session(s) — ${reason}`);

    for (const sid of sessionIds) {
      const browser = this._activeBrowsers.get(sid);
      // Stop local consumers first: no further commands should be issued.
      browser?._markEnded(reason);
      this._dropP2p(sid);
      this._p2pAttempts.delete(sid);
      this._p2pGaveUp.delete(sid);
      this._activeBrowsers.delete(sid);
      this._endSessionOverHttp(sid, reason);
    }
  }

  /** Best-effort backend-side stop; the relay path is already dead here. */
  private _endSessionOverHttp(sessionId: string, reason: string): void {
    const url = `${this._apiUrl}/api/sessions/${sessionId}/end`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this._apiKey}` };
    if (this._basicAuth) {
      const enc = typeof Buffer !== 'undefined'
        ? Buffer.from(`${this._basicAuth[0]}:${this._basicAuth[1]}`).toString('base64')
        : btoa(`${this._basicAuth[0]}:${this._basicAuth[1]}`);
      headers['X-Basic-Auth'] = `Basic ${enc}`;
    }
    fetch(url, { method: 'POST', headers, body: JSON.stringify({ reason }) })
      .then((resp) => {
        if (!resp.ok) console.warn(`client: session ${sessionId} end returned ${resp.status}`);
      })
      .catch((err) => {
        console.warn(`client: session ${sessionId} end failed:`, (err as Error)?.message ?? err);
      });
  }

  /**
   * Re-check P2P for sessions that are on the WS path.
   *
   * `_p2pFallback` used to be permanent: once a DC send failed, the session
   * stayed on WS until the client reconnected (or forever, if the socket never
   * dropped). A slow fallback is fine; a permanent one means a healthy rental
   * runs degraded for hours. Bounded by the same per-session retry budget.
   */
  private _startP2pRecheck(): void {
    this._stopP2pRecheck();
    if (!this._p2pEnabled) return;
    this._p2pRecheckTimer = setInterval(() => {
      if (this._closed) return;
      for (const sid of [...this._activeBrowsers.keys()]) {
        if (this._p2pSessions.has(sid)) continue; // already on a live DC
        this._retryP2p(sid, 'ws-recheck');
      }
    }, P2P_RECHECK_INTERVAL_MS);
  }

  private _stopP2pRecheck(): void {
    if (this._p2pRecheckTimer) {
      clearInterval(this._p2pRecheckTimer);
      this._p2pRecheckTimer = null;
    }
  }

  private _startHeartbeat(): void {
    this._stopHeartbeat();
    this._pingTimer = setInterval(() => {
      try {
        this._wsSend({ type: 'ping' });
      } catch {
        // If send fails, WS close handler will trigger reconnect
      }
    }, PING_INTERVAL);

    this._pongTimer = setTimeout(() => {
      this._checkPongTimeout();
    }, PONG_TIMEOUT);
  }

  private _stopHeartbeat(): void {
    this._stopP2pRecheck();
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._pongTimer) {
      clearTimeout(this._pongTimer);
      this._pongTimer = null;
    }
  }

  private _checkPongTimeout(): void {
    if (this._closed) return;
    const elapsed = Date.now() - this._lastPongAt;
    if (elapsed >= PONG_TIMEOUT) {
      // Heartbeat timeout — close and reconnect
      this._closeWs();
      if (this._reconnect) {
        this._scheduleReconnect();
      }
    } else {
      // Schedule next check
      this._pongTimer = setTimeout(() => {
        this._checkPongTimeout();
      }, PONG_TIMEOUT - elapsed);
    }
  }

  private _handleMessage(data: WebSocket.Data): void {
    // Update liveness on any message (GAP2: prevent false heartbeat timeout when CDP traffic flows)
    this._lastPongAt = Date.now();

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(msg.type ?? '');
    const sessionId = msg.session_id ? String(msg.session_id) : null;
    const sid = msg.session_id != null ? String(msg.session_id) : msg.event_id != null ? String(msg.event_id) : null;

    switch (type) {
      case 'pong':
        this._lastPongAt = Date.now();
        break;

      case 'rent_pending':
        this._onRentPending(msg);
        break;

      case 'match':
        this._onMatch(msg);
        break;

      case 'rent.error':
        this._onRentError(msg);
        break;

      case 'resume_ok':
        this._onResumeOk(msg);
        break;

      case 'resume_failed':
        this._onResumeFailed(msg);
        break;

      case 'attach_ok':
        this._onAttachOk(msg);
        break;

      case 'attach_failed':
        this._onAttachFailed(msg);
        break;

      case 'join_ok':
        this._onJoinOk(msg);
        break;

      case 'cdp_response':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onCdpResponse(msg, 'ws');
        }
        break;

      case 'cdp_event':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onCdpEvent(msg);
        }
        break;

      case 'tab_opened':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onTabOpened(msg);
        }
        break;

      case 'session.ended':
      case 'session_ended':
      case 'session_end':
        // Relay may send session_id or event_id (both equal session.id on match).
        if (sid) {
          const browser = this._activeBrowsers.get(sid);
          browser?._onSessionEnded(msg);
        }
        break;

      case 'session.provider_disconnected':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onProviderDisconnected();
        }
        break;

      case 'session.provider_reconnected':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onProviderReconnected();
        }
        break;

      case 'user_events':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onUserEvents(msg);
        }
        break;

      case 'chat.message':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onChatMessage((msg.payload ?? msg) as Record<string, unknown>);
        }
        break;

      case 'chat.read':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onChatRead((msg.payload ?? msg) as Record<string, unknown>);
        }
        break;

      case 'chat.send_ack':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onChatSendAck(msg);
        }
        break;

      case 'chat.error':
        if (sessionId) {
          const browser = this._activeBrowsers.get(sessionId);
          browser?._onChatSendError(msg);
        }
        break;

      // ── P2P WebRTC signaling ──────────────────────────────

      case 'webrtc.answer':
        // Per session: another rental's channel must not receive this SDP.
        if (sessionId && this.p2pFor(sessionId) !== null) {
          this._handleP2pAnswer(sessionId, msg);
        }
        break;

      case 'webrtc.offer':
        {
          const iceServers = msg.ice_servers as RTCIceServer[] | undefined;
          if (iceServers) {
            this._p2pIceServers = iceServers;
          }
          if (sessionId && this._p2pEnabled) {
            this._initP2PFromOffer(sessionId, msg).catch((err) => {
              console.warn('p2p: failed to handle incoming offer:', err);
            });
          }
        }
        break;

      case 'webrtc.ice_candidate':
        {
          // Route to the session that owns the handshake, never to a sibling's.
          const iceTransport = sessionId ? this.p2pFor(sessionId) : null;
          if (iceTransport !== null) {
            iceTransport.addIceCandidate({
              candidate: String(msg.candidate ?? ''),
              sdpMid: msg.sdp_mid != null ? String(msg.sdp_mid) : null,
              sdpMLineIndex: msg.sdp_mline_index != null ? Number(msg.sdp_mline_index) : 0,
            }).catch(() => {
              // Silently skip invalid candidates
            });
          }
        }
        break;

      case 'error':
        this._onError(msg);
        break;
    }
  }

  /** Remove a pending rent (resolved, rejected, timed out or cancelled). */
  private _removePendingRent(pending: PendingRent): void {
    const idx = this._pendingRents.indexOf(pending);
    if (idx >= 0) this._pendingRents.splice(idx, 1);
  }

  private _onRentPending(msg: Record<string, unknown>): void {
    const eventId = String(msg.event_id ?? '');
    const scheduleId = Number(msg.schedule_id ?? 0);
    // The relay binds the event to a rent: `schedule_id` (when sent) says
    // WHICH rent, so an out-of-order rent_pending cannot cross two callers'
    // event ids. Without it the oldest unbound pending takes the event — the
    // legacy shape.
    let target = scheduleId
      ? this._pendingRents.find((p) => p.scheduleId === scheduleId && !p.eventId)
      : undefined;
    if (!target) target = this._pendingRents.find((p) => !p.eventId);
    if (target && eventId) target.eventId = eventId;
  }

  private _onMatch(msg: Record<string, unknown>): void {
    const eventId = String(msg.event_id ?? '');
    const scheduleId = Number(msg.schedule_id ?? 0);
    const sessionId = String(msg.session_id ?? '');

    if (msg.requires_ack) {
      try { this._wsSend({ type: 'match_ack', session_id: sessionId }); } catch { /* ignore */ }
    }

    const idx = _matchPendingRent(this._pendingRents, eventId, scheduleId);
    if (idx >= 0) {
      const [pending] = this._pendingRents.splice(idx, 1);
      clearTimeout(pending.timer);

      const match: Match = {
        session_id: sessionId,
        schedule_id: scheduleId,
        event_id: eventId || null,
        chat_topic_id: msg.chat_topic_id ? String(msg.chat_topic_id) : null,
        provider_user_id: msg.provider_user_id != null ? Number(msg.provider_user_id) : null,
        started_at: Date.now(),
        browser_info: (msg.browser_info as Record<string, unknown>) ?? {},
      };

      // NOTE: P2P init is NOT started here. _initP2P creates the RTCPeerConnection
      // and the offer; doing that inside the WS onmessage handler stalls the
      // createOffer promise in the browser (canvas context) and the offer never
      // goes out → no cmd DC → input dead. rent() (top-level) calls _initP2P
      // right after match instead, mirroring the legacy front.
      pending.resolve(match);
      return;
    }

    // No one is waiting for this match: it arrived after the rent call gave
    // up on it. Hand it to the late-match listeners (the daemon) so a rental
    // that is billing on the relay does not end up unowned.
    if (sessionId && this._lateMatchHandlers.length > 0 && !this._activeBrowsers.has(sessionId)) {
      const match: Match = {
        session_id: sessionId,
        schedule_id: scheduleId,
        event_id: eventId || null,
        chat_topic_id: msg.chat_topic_id ? String(msg.chat_topic_id) : null,
        provider_user_id: msg.provider_user_id != null ? Number(msg.provider_user_id) : null,
        started_at: Date.now(),
        browser_info: (msg.browser_info as Record<string, unknown>) ?? {},
      };
      for (const h of this._lateMatchHandlers) {
        try { h(match); } catch { /* listener errors must not break dispatch */ }
      }
    }
  }

  private _onRentError(msg: Record<string, unknown>): void {
    const eventId = String(msg.event_id ?? '');
    const code = String(msg.code ?? '');
    const message = String(msg.message ?? '');
    const scheduleId = Number(msg.schedule_id ?? 0);

    // Same attribution as `match`: event_id, then schedule, then the oldest
    // pending (the relay sometimes omits the event id on an early refusal).
    let idx = _matchPendingRent(this._pendingRents, eventId, scheduleId);
    if (idx < 0 && this._pendingRents.length > 0) idx = 0;
    const pending = idx >= 0 ? this._pendingRents.splice(idx, 1)[0] : undefined;

    if (pending) {
      clearTimeout(pending.timer);
      if (code === 'provider_offline') {
        pending.reject(new ProviderOffline(message));
      } else {
        pending.reject(new TransportError(message || `Rent error: ${code}`));
      }
    }
  }

  private _onResumeOk(msg: Record<string, unknown>): void {
    const sessionId = String(msg.session_id ?? '');
    const pending = this._pendingResumes.get(sessionId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pendingResumes.delete(sessionId);

    const match: Match = {
      session_id: sessionId,
      event_id: msg.event_id != null ? String(msg.event_id) : null,
      schedule_id: Number(msg.schedule_id ?? 0),
      chat_topic_id: msg.chat_topic_id ? String(msg.chat_topic_id) : null,
      provider_user_id: msg.provider_user_id != null ? Number(msg.provider_user_id) : null,
      started_at: Date.now(),
      browser_info: (msg.browser_info as Record<string, unknown>) ?? {},
    };

    pending.resolve(match);
  }

  private _onResumeFailed(msg: Record<string, unknown>): void {
    const sessionId = String(msg.session_id ?? '');
    const reason = String(msg.reason ?? '');
    const pending = this._pendingResumes.get(sessionId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pendingResumes.delete(sessionId);

    switch (reason) {
      case 'expired':
        pending.reject(new SessionExpired());
        break;
      case 'not_owner':
        pending.reject(new NotOwner());
        break;
      case 'not_found':
        pending.reject(new SessionNotFound());
        break;
      default:
        pending.reject(new SessionNotFound(reason));
    }
  }

  private _onAttachOk(msg: Record<string, unknown>): void {
    const scheduleId = Number(msg.schedule_id ?? 0);
    const sessionId = String(msg.session_id ?? '');
    const pending = this._pendingAttaches.get(scheduleId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pendingAttaches.delete(scheduleId);

    const match: Match = {
      session_id: sessionId,
      schedule_id: scheduleId,
      event_id: msg.event_id != null ? String(msg.event_id) : null,
      chat_topic_id: msg.chat_topic_id ? String(msg.chat_topic_id) : null,
      provider_user_id: msg.provider_user_id != null ? Number(msg.provider_user_id) : null,
      started_at: Date.now(),
      browser_info: (msg.browser_info as Record<string, unknown>) ?? {},
    };

    pending.resolve(match);
  }

  private _onAttachFailed(msg: Record<string, unknown>): void {
    const scheduleId = Number(msg.schedule_id ?? 0);
    const reason = String(msg.reason ?? 'attach_failed');
    const pending = this._pendingAttaches.get(scheduleId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pendingAttaches.delete(scheduleId);
    pending.reject(new CekiBrowserError(reason));
  }

  private _onJoinOk(msg: Record<string, unknown>): void {
    const sessionId = String(msg.session_id ?? '');
    const pending = this._pendingJoins.get(sessionId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pendingJoins.delete(sessionId);

    // join_ok is minimal on the relay side ({ type, session_id }); if a
    // future relay includes the metadata, take it, otherwise fall back to
    // what the caller supplied through opts.
    const scheduleId = Number(msg.schedule_id ?? pending.opts?.scheduleId ?? 0);

    const match: Match = {
      session_id: sessionId,
      schedule_id: Number.isFinite(scheduleId) ? scheduleId : 0,
      event_id: msg.event_id != null ? String(msg.event_id) : null,
      chat_topic_id: msg.chat_topic_id ? String(msg.chat_topic_id) : null,
      provider_user_id: msg.provider_user_id != null ? Number(msg.provider_user_id) : null,
      started_at: Date.now(),
      browser_info: (msg.browser_info as Record<string, unknown>) ?? {},
    };

    pending.resolve(match);
  }

  private _onError(msg: Record<string, unknown>): void {
    const code = Number(msg.code ?? 0);
    const reason = String(msg.reason ?? msg.message ?? '').trim();
    const sessionId = msg.session_id ? String(msg.session_id) : null;

    // Route session-specific errors to browser
    if (sessionId) {
      const browser = this._activeBrowsers.get(sessionId);
      if (browser) {
        switch (code) {
          case -1011: // heartbeat timeout
            browser._onSessionEnded({ reason: 'heartbeat_timeout' });
            return;
          case -1012:
            browser._onError({ reason: 'insufficient_funds' });
            return;
          case -1013:
            browser._onError({ reason: 'rate_limit_exceeded' });
            return;
          case -1015: // provider_declined
            browser._onSessionEnded({ reason: 'provider_declined' });
            return;
          case -1018: // killed
            browser._onSessionEnded({ reason: 'killed' });
            return;
          case -1050:
            browser._onError({ reason: `cdp_unrecoverable: ${reason}` });
            return;
          default:
            browser._onError(msg);
            return;
        }
      }
    }

    // Global errors — reject pending operations
    let err: CekiBrowserError;
    switch (code) {
      case -1012:
        err = new InsufficientFunds(reason || undefined);
        this._rejectAllPending(err);
        break;
      case -1013:
        // relay sends retry_after as a string (e.g. "9"); accept both string and number
        const retryAfter = Number(msg.retry_after ?? 0);
        err = new RateLimitExceeded(Number.isFinite(retryAfter) ? retryAfter : 0, reason || undefined);
        this._rejectAllPending(err);
        break;
      case -1015:
        err = new ProviderOffline(reason || undefined);
        if (this._pendingRents.length > 0) this._rejectFirstPendingRent(err);
        else this._rejectFirstPendingJoin(new CekiBrowserError(reason || 'join rejected'));
        break;
      default:
        err = new CekiBrowserError(reason || `relay error ${code}`);
        if (this._pendingRents.length > 0) this._rejectFirstPendingRent(err);
        else this._rejectFirstPendingJoin(err);
        break;
    }
  }

  private _rejectFirstPendingRent(err: Error): void {
    const pending = this._pendingRents.shift();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private _rejectFirstPendingJoin(err: Error): void {
    const first = this._pendingJoins.values().next();
    if (first.done) return;
    const pending = first.value;
    clearTimeout(pending.timer);
    this._pendingJoins.delete(pending.sessionId);
    const msg = err.message || '';
    if (/session_not_found|not_found/.test(msg)) {
      pending.reject(new SessionNotFound(msg));
    } else {
      pending.reject(err);
    }
  }

  private _rejectAllPending(err: Error): void {
    this._rejectPending(err);
  }

  private _resolveHumanizer(opts?: RentOptions): Humanizer | null {
    const hasEnv = typeof process !== 'undefined';
    if (hasEnv && process.env.CEKI_HUMAN_DISABLE === '1') return null;
    const human = opts?.human;
    if (human === null || human === undefined) {
      const envPreset = hasEnv ? process.env.CEKI_HUMAN_PROFILE : undefined;
      const envPath = hasEnv ? process.env.CEKI_HUMAN_PROFILE_PATH : undefined;
      if (envPath) return new Humanizer(HumanProfile.load(envPath));
      if (envPreset) return new Humanizer(HumanProfile.loadPreset(envPreset));
      return new Humanizer(HumanProfile.loadPreset('natural'));
    }
    if (human === 'natural' || human === 'careful') {
      return new Humanizer(HumanProfile.loadPreset(human));
    }
    return null;
  }

  // ──────────────────────────────────────────────────────────
  // P2P WebRTC transport
  // ──────────────────────────────────────────────────────────

  /**
   * Handle incoming webrtc.answer — set as remote description.
   */
  private _handleP2pAnswer(sessionId: string, msg: Record<string, unknown>): void {
    const sdp = String(msg.sdp ?? '');
    if (!sdp) return;

    this.p2pFor(sessionId)?.setRemoteDescription(sdp, 'answer').catch((err) => {
      console.warn('p2p: setRemoteDescription failed:', err);
    });
  }

  /**
   * Initialize P2P WebRTC transport after a successful match.
   *
   * Creates a ``WebRTCTransport``, wires ICE candidate callback to send
   * via WS signaling, creates an offer, and sends ``webrtc.offer``.
   *
   * Mirrors the front flow in ``useWebRTCP2P.js createAndSendOffer``.
   */
  /**
   * Fetch TURN/STUN servers from the backend `GET /api/ice-servers` (same
   * endpoint the legacy front useWebRTCP2P.getIceServers() calls). P2P through
   * NAT needs the TURN server — STUN-only candidates get filtered by the
   * extension (private-IP) and ICE never completes. Without this the renter
   * (who initiates the offer) has no TURN and P2P silently falls back to WS.
   */
  private async _fetchIceServers(): Promise<RTCIceServer[] | null> {
    try {
      const url = `${this._apiUrl}/api/ice-servers`;
      const headers: Record<string, string> = {
        'Authorization': `Bearer ${this._apiKey}`,
      };
      if (this._basicAuth) {
        const enc = typeof Buffer !== 'undefined'
          ? Buffer.from(`${this._basicAuth[0]}:${this._basicAuth[1]}`).toString('base64')
          : btoa(`${this._basicAuth[0]}:${this._basicAuth[1]}`);
        headers['X-Basic-Auth'] = `Basic ${enc}`;
      }
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      let resp: Response;
      try {
        resp = await fetch(url, { headers, signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
      if (!resp.ok) return null;
      const data = await resp.json() as { iceServers?: RTCIceServer[] };
      return Array.isArray(data.iceServers) && data.iceServers.length > 0 ? data.iceServers : null;
    } catch (e) {
      console.warn('p2p: failed to fetch ice-servers:', (e as Error)?.message || e);
      return null;
    }
  }

  /**
   * Set TURN/STUN servers before a rent so the P2P offer is created with the
   * right ICE config. Mirrors the legacy front: it fetches GET /api/ice-servers
   * BEFORE creating the RTCPeerConnection. Calling this up front (e.g. right
   * after connectAsUserSession, before rent) removes the blocking fetch from
   * _initP2P so the webrtc.offer always goes out immediately and reliably.
   */
  setIceServers(servers: RTCIceServer[]): void {
    if (Array.isArray(servers) && servers.length > 0) this._p2pIceServers = servers;
  }

  private async _initP2P(sessionId: string): Promise<void> {
    // Initialization is per session. A stuck flag on one session must not
    // block another, and a live channel on one must not cancel this one.
    if (this._p2pInitializing.has(sessionId)) {
      const stuck = !this._p2pSessions.has(sessionId);
      if (!stuck) return; // this session already has a live transport
      console.log('[p2p-diag] _initP2P: previous init hung, resetting flag');
    }
    this._p2pInitializing.add(sessionId);

    try {
      // A stale transport from an earlier attempt for THIS session would stall
      // createOffer on a dead pc. Rebuild so the offer always goes out.
      const existing = this._p2pSessions.get(sessionId);
      if (existing) {
        if (existing.cmdDcOpen || existing.isConnected) {
          return; // genuinely live for this session — keep it
        }
        console.log('[p2p-diag] _initP2P: stale transport, rebuilding');
        this._p2pSessions.delete(sessionId);
        await existing.close().catch(() => {});
      }

      // Merge discovered ICE servers with constructor defaults/environment.
      // TURN servers must be known BEFORE the offer is created (the legacy
      // front fetches GET /api/ice-servers before new RTCPeerConnection).
      // _p2pIceServers is populated by setIceServers() (adapter prefetches it
      // before rent) or from relay ice_servers. NO blocking fetch here — the
      // webrtc.offer must go out immediately, else the P2P handshake stalls.
      const iceServers: RTCIceServer[] = this._p2pIceServers ?? [
        { urls: 'stun:stun.l.google.com:19302' },
      ];

      // Cold-start retry: a freshly matched provider is often still booting
      // (proxy/fingerprint/Chrome/extension), so the relay buffers our
      // webrtc.offer until the extension connects (~15-20s in dev). A single
      // fixed wait (< cold start) made P2P silently fall back to WS every
      // time. Re-send the offer on a 15s cadence, up to a 90s total budget.
      //
      // ONE transport for the whole budget — the offer is re-sent, not
      // re-created. Rebuilding the peer connection each round (the previous
      // shape) meant the provider's answer to round N could land on round N+1's
      // fresh pc, where it was dropped as a stale answer: the offer side opened
      // its data channels and streamed frames while the renter's transport
      // stayed in `new`. One pc with one SDP keeps the answer and the offer
      // paired by construction — there is nothing to match.
      //
      // Re-sending the SAME SDP is safe: it does not call createOffer again, so
      // no second 'ceki-cmd' data channel appears (the old double-offer bug was
      // a second createOffer, not a second send).
      const deadline = Date.now() + P2P_RETRY_TOTAL_MS;

      // Yield to the microtask queue BEFORE constructing the RTCPeerConnection.
      // The legacy front does `await getIceServers()` right before
      // `new RTCPeerConnection` — that async fetch hands control back to the
      // event loop, so the PC is created in a clean task context. Without this
      // yield, when _initP2P runs synchronously out of the WS onmessage handler
      // (canvas flow), `createOffer()` stalls and the offer never goes out →
      // no cmd DC → input dead.
      await Promise.resolve();

      const attempt = new WebRTCTransport({
        iceServers,
        iceTransportPolicy: (typeof process !== 'undefined'
          && process.env.CEKI_ICE_TRANSPORT_POLICY === 'relay')
          ? 'relay'
          : undefined,
      });

      // Wire ICE candidate callback → WS signaling
      attempt.onIceCandidate = (candidate) => {
        const payload: Record<string, unknown> = {
          type: 'webrtc.ice_candidate',
          session_id: sessionId,
          candidate: candidate.candidate ?? '',
          sdp_mid: candidate.sdpMid ?? null,
          sdp_mline_index: candidate.sdpMLineIndex ?? 0,
          fingerprint: attempt.localFingerprint ?? '',
        };
        try {
          this._wsSend(payload);
        } catch {
          // Best-effort ICE candidate send
        }
      };

      // Wire CDP message callback → route to active browser
      attempt.onCdpMessage = (msg) => {
        const cmdId = msg.id;
        const method = String(msg.method ?? '');
        const sid = String(msg.session_id ?? sessionId);
        const browser = this._activeBrowsers.get(sid);
        if (browser) {
          if (cmdId != null) {
            browser._onCdpResponse(msg, 'dc');
          } else if (method) {
            browser._onCdpEvent(msg);
          }
        }
      };

      // Wire capture-data callback → route video frames to the active browser.
      attempt.onCaptureData = (msg) => {
        const browser = this._activeBrowsers.get(sessionId);
        if (browser) {
          browser._onCaptureData(msg);
        }
      };

      // Wire connection state callback for lifecycle monitoring
      attempt.onConnectionState = (state) => {
        if (state === 'failed') {
          if (this._p2pSessions.get(sessionId) === attempt) {
            this._p2pSessions.delete(sessionId);
          }
        attempt.close().catch(() => {});
        // The channel died mid-rent: retry it (bounded) instead of
        // silently living on the WS path for the rest of the rental.
        setTimeout(() => this._retryP2p(sessionId, 'dc-failed'), P2P_RETRY_COOLDOWN_MS);
      }
      };

      // Register the attempt for THIS session before the handshake, so the
      // IceCandidate/answer handlers of the same session can find it.
      this._p2pLast.set(sessionId, attempt);
      this._p2pSessions.set(sessionId, attempt);

      const offer = await attempt.createOffer();
      const offerPayload = {
        type: 'webrtc.offer' as const,
        session_id: sessionId,
        sdp: offer,
        fingerprint: attempt.localFingerprint ?? '',
        // The host needs TURN/STUN to create its RTCPeerConnection with
        // working ICE. Without ice_servers in the offer the provider's peer
        // is created STUN-only (private host candidates are filtered), so
        // ICE never completes through NAT and the cmd data channel never
        // opens. Mirror the legacy front: send the same ICE servers the
        // renter prefetched.
        ice_servers: iceServers,
      };

      let opened = false;
      while (Date.now() < deadline) {
        if (!opened) {
          // Re-send the SAME offer (same SDP, same pc). Only the first send
          // matters unless the provider was not yet listening — a cold-start
          // provider misses the early ones and answers a later copy.
          await this._wsSend(offerPayload);
        }
        try {
          await Promise.race([
            attempt.waitForDcOpen(),
            new Promise<void>((_, reject) =>
              setTimeout(() => reject(new Error('DC timeout')), P2P_RETRY_STEP_MS),
            ),
          ]);
          this._p2pReady = true;
          this._p2pSessions.set(sessionId, attempt);
          this._p2pAttempts.delete(sessionId);
          opened = true;
          break;
        } catch {
          console.warn('p2p: DC not open within ' + (P2P_RETRY_STEP_MS / 1000) + 's, re-sending offer (budget to ' + (P2P_RETRY_TOTAL_MS / 1000) + 's)');
        }
      }
      if (!opened) {
        // Budget exhausted with no channel — release the pc; the WS path
        // keeps the session usable.
        if (this._p2pSessions.get(sessionId) === attempt) this._p2pSessions.delete(sessionId);
        await attempt.close().catch(() => {});
      }
      if (!opened) {
        console.warn('p2p: P2P not established within ' + (P2P_RETRY_TOTAL_MS / 1000) + 's — WS fallback');
      }
    } catch (err) {
      // Fallback: P2P failed for this session, its WS path continues to work
      this._dropP2p(sessionId);
    } finally {
      this._p2pInitializing.delete(sessionId);
      this._resolveP2pReady?.();
    }
  }

  /**
   * Initialize P2P from an incoming webrtc.offer (host-initiated).
   *
   * Used in the agent-attach flow where the extension (host) creates the
   * offer and sends it via the relay. This method creates a
   * ``WebRTCTransport``, sets the remote description from the offer,
   * creates an answer, and sends the answer back.
   */
  private async _initP2PFromOffer(sessionId: string, msg: Record<string, unknown>): Promise<void> {
    // Per session: a handshake already running for another rental must not
    // swallow this one's offer.
    if (this._p2pInitializing.has(sessionId)) return;
    if (this._p2pSessions.has(sessionId)) return; // already initialized
    this._p2pInitializing.add(sessionId);

    try {

      const iceServers: RTCIceServer[] = this._p2pIceServers
        ?? (msg.ice_servers as RTCIceServer[] | undefined)
        ?? [{ urls: 'stun:stun.l.google.com:19302' }];

      const transport = new WebRTCTransport({
        iceServers,
        iceTransportPolicy: (typeof process !== 'undefined'
          && process.env.CEKI_ICE_TRANSPORT_POLICY === 'relay')
          ? 'relay'
          : undefined,
      });

      // Wire ICE candidate callback → WS signaling
      transport.onIceCandidate = (candidate) => {
        const payload: Record<string, unknown> = {
          type: 'webrtc.ice_candidate',
          session_id: sessionId,
          candidate: candidate.candidate ?? '',
          sdp_mid: candidate.sdpMid ?? null,
          sdp_mline_index: candidate.sdpMLineIndex ?? 0,
          fingerprint: transport.localFingerprint ?? '',
        };
        try {
          this._wsSend(payload);
        } catch {
          // Best-effort ICE candidate send
        }
      };

      // Wire CDP message callback → route to active browser
      transport.onCdpMessage = (innerMsg) => {
        const cmdId = innerMsg.id;
        const method = String(innerMsg.method ?? '');
        const browser = this._activeBrowsers.get(sessionId);
        if (browser) {
          if (cmdId != null) {
            browser._onCdpResponse(innerMsg, 'dc');
          } else if (method) {
            browser._onCdpEvent(innerMsg);
          }
        }
      };

      // Wire capture-data callback → route video frames to the active browser
      // (same as _initP2P — video-frame arrives on the ceki-capture DC).
      transport.onCaptureData = (innerMsg) => {
        const browser = this._activeBrowsers.get(sessionId);
        if (browser) {
          browser._onCaptureData(innerMsg);
        }
      };

      // Wire connection state callback
      transport.onConnectionState = (state) => {
        if (state === 'failed' && this._p2pSessions.get(sessionId) === transport) {
          this._p2pSessions.delete(sessionId);
          transport.close().catch(() => {});
          setTimeout(() => this._retryP2p(sessionId, 'dc-failed'), P2P_RETRY_COOLDOWN_MS);
        }
      };

      this._p2pLast.set(sessionId, transport);
      this._p2pSessions.set(sessionId, transport);

      const sdp = String(msg.sdp ?? '');
      const answerSdp = await transport.createAnswer(sdp);
      const fingerprint = transport.localFingerprint ?? '';

      await this._wsSend({
        type: 'webrtc.answer',
        session_id: sessionId,
        sdp: answerSdp,
        fingerprint,
      });

      // Wait for DC to open after answer is sent (DC was created inside createAnswer).
      try {
        await Promise.race([
          transport.waitForDcOpen(),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('DC timeout')), 15000),
          ),
        ]);
        this._p2pReady = true;
      } catch {
        console.warn('p2p: DC not open within 15s — P2P disabled, WS fallback');
        this._p2pSessions.delete(sessionId);
        await transport.close().catch(() => {});
      }
    } catch (err) {
      // Fallback: this session's WS path continues to work
      this._dropP2p(sessionId);
    } finally {
      this._p2pInitializing.delete(sessionId);
      this._resolveP2pReady?.();
    }
  }
}

/** Factory function: create a connected Client */
export async function connect(apiKey: string, opts?: Partial<ConnectOptions>): Promise<Client> {
  return Client.create(apiKey, opts);
}
