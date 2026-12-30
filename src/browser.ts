// NOTE: `mime-types` (node:path dep) replaced by inline _detectMime table so
// this module stays browser-bundle-safe.
import { TimeoutError, SessionEnded, CaptchaError, CaptchaTimeoutError, CloudflareChallengeError } from './errors.js';
import { classifyPage, solveChallengePage } from './challenge.js';
import { BrowserChat } from './chat.js';
import { BrowserProfile } from './profile.js';
import { BrowserVault } from './vault.js';
import { saveSession, getLastSeenTs, updateLastSeenTs } from './state.js';
import type { Match, ScreenshotOptions, ScrollOptions, Snapshot, ChatMessage, CaptchaOptions, CaptchaResult, ScreencastOptions } from './types.js';
import type { Client } from './client.js';

import { Humanizer } from './humanize/humanizer.js';
import { HumanProfile } from './humanize/profile.js';
import { keymapForChar } from './humanize/keymap.js';

// Consecutive command timeouts that mean "this rental is unreachable".
// Deliberately above a single flake (a slow page, a heavy screenshot) and below
// "the user will notice on their own": 5 fits both.
const MAX_FAILED_COMMANDS_BEFORE_GIVING_UP = 5;
export type { Humanizer, HumanProfile };

// Optional dependency: zerodom's deterministic DOM→interaction-graph parser.
// Loaded lazily so the core SDK works without it; `page()`/`act()` throw a
// clear error when it is missing.
let _zerodom: typeof import('@vexralabs/zerodom') | null = null;
function _loadZerodom(): typeof import('@vexralabs/zerodom') {
  if (_zerodom === null) {
    try {
      _zerodom = require('@vexralabs/zerodom');
    } catch {
      _zerodom = undefined as unknown as typeof import('@vexralabs/zerodom') | null;
      throw new Error(
        'page()/act() require the optional dependency `@vexralabs/zerodom`: ' +
        'npm install @vexralabs/zerodom',
      );
    }
  }
  if (!_zerodom) throw new Error('zerodom failed to load');
  return _zerodom;
}

interface PendingCdp {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Transport through which this CDP was sent — for dedup with WS echo */
  _cdpTransport?: 'dc' | 'ws';
}

// task 4109 — anti-detect branching for Browser.type().
// When both gates pass, a long text-with-selector call routes through the
// real system-clipboard Ctrl+V path (from task 4098) instead of the per-key
// Ceki.typeText path. Perfect per-key rhythm on a long string is a classic
// bot signal; a paste event with inputType=insertFromPaste looks like the
// normal "user pasted from clipboard" behavior. Named constants live at
// module scope (not inside the method) so tests can pin them and future
// tuning does not leave magic numbers in two places. Exported for tests.
export const TYPE_PASTE_MIN_CHARS = 500;
export const TYPE_PASTE_PROBABILITY = 0.625;

/**
 * Unwrap a `Runtime.evaluate` reply to its `{ value, exceptionDetails }` body.
 *
 * Deployed extension versions differ in what they put on the wire: the plain
 * CDP shape (`{ result: { value } }`) and a P2P DataChannel variant that wraps
 * the SW response one level deeper (`{ result: { result: { value } } }`).
 * Reading only the first form silently yields `undefined` on the second — the
 * bug that made a failed navigation indistinguishable from a successful one.
 */
function _unwrapEvaluate(resp: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!resp || typeof resp !== 'object') return null;
  const first = resp.result as Record<string, unknown> | undefined;
  // No `result` key at all: some extension paths already hand back the body.
  if (!first || typeof first !== 'object') return resp;
  const nested = first.result as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    // Nested form: the outer body carries only the inner envelope.
    return nested;
  }
  return first;
}

type EventHandler = (method: string, params: Record<string, unknown>) => void;
type TabHandler = (url: string) => void;
type VoidHandler = () => void;
type UserEventHandler = (events: Record<string, unknown>[]) => void;
type CaptureFrameHandler = (frame: Record<string, unknown>) => void;
type DownloadHandler = (event: Record<string, unknown>) => void;

export class Browser {
  readonly sessionId: string;
  readonly browserId: number;
  readonly scheduleId: number;
  readonly chatTopicId: string | null;
  readonly browserInfo: Record<string, unknown>;
  readonly providerUserId: number | null;
  /** @internal */ _eventId: string | null;

  readonly chat: BrowserChat;
  readonly profile: BrowserProfile;
  readonly vault: BrowserVault;

  /** @internal */ _client: Client;
  /** @internal */ _humanizer: Humanizer | null = null;
  /** @internal — bound vault session id when rented with vault=<id> or restored */
  _vaultSessionId: number | null = null;
  /** @internal — once DC fails, stay on WS for this session */
  _p2pFallback = false;
  /** @internal */ _lastPointer: [number, number] | null = null;
  /** @internal */ _lastSeenTs: string | null = null;
  /** @internal */ _cdpCounter = 1;
  /** @internal */ _pendingCdp: Map<number, PendingCdp> = new Map();
  /**
   * @internal Commands that timed out back to back since the last success.
   *
   * A dead socket is not the only way a rental stops working: the relay can
   * keep the socket open and the provider stop answering, in which case every
   * command times out on a session that looks healthy. After
   * `MAX_FAILED_COMMANDS` consecutive timeouts the session is treated as
   * unreachable and ended, so it cannot bill in the background.
   */
  /** @internal */ _failedCommands = 0;
  /** @internal */ _ended: Promise<string>;
  /** @internal */ _endedReason: string | null = null;
  /** @internal */ _resolveEnded!: (reason: string) => void;

  private _eventHandlers: EventHandler[] = [];
  private _tabHandlers: TabHandler[] = [];
  private _disconnectHandlers: VoidHandler[] = [];
  private _reconnectHandlers: VoidHandler[] = [];
  private _userEventHandlers: UserEventHandler[] = [];
  private _captureFrameHandlers: CaptureFrameHandler[] = [];
  private _downloadHandlers: DownloadHandler[] = [];

  /** @internal */
  get _apiKey(): string {
    return this._client._apiKey;
  }

  /** @internal */
  get _chatUrl(): string {
    return this._client._chatUrl;
  }

  /** @internal */
  get _basicAuth(): [string, string] | undefined {
    return this._client._basicAuth;
  }

  constructor(client: Client, match: Match, humanizer?: Humanizer | null) {
    this._client = client;
    this.sessionId = match.session_id;
    this.browserId = match.schedule_id;
    this.scheduleId = match.schedule_id;
    this.chatTopicId = match.chat_topic_id ?? null;
    this.browserInfo = match.browser_info ?? {};
    this.providerUserId = match.provider_user_id ?? null;
    this._eventId = match.event_id ?? null;
    this._humanizer = humanizer ?? null;

    this.chat = new BrowserChat(this);
    this.profile = new BrowserProfile(this);
    this.vault = new BrowserVault(this);

    this._ended = new Promise<string>((resolve) => {
      this._resolveEnded = resolve;
    });

    // Load last_seen_ts from state
    this._lastSeenTs = getLastSeenTs(this.sessionId);

    // Save session state
    saveSession(this.sessionId, {
      session_id: this.sessionId,
      chat_topic_id: this.chatTopicId,
      schedule_id: this.scheduleId,
      last_seen_ts: this._lastSeenTs,
    });
  }

  /** @internal — send raw message via client WS */
  _sendRaw(msg: Record<string, unknown>): void {
    this._client._wsSend(msg);
  }

  async send(
    cdp: { method: string; params?: Record<string, unknown> },
    timeout = 30000,
  ): Promise<unknown> {
    if (this._endedReason) {
      throw new SessionEnded(this._endedReason);
    }

    const id = this._cdpCounter++;
    const p2p = this._client.p2pFor(this.sessionId);
    const usingDc = p2p !== null && !this._p2pFallback;

    const wsMsg: Record<string, unknown> = {
      type: 'cdp',
      session_id: this.sessionId,
      id,
      method: cdp.method,
      params: cdp.params ?? {},
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingCdp.delete(id);
        reject(new TimeoutError(`CDP ${cdp.method} timed out after ${timeout}ms`));
        this._onCommandTimeout(cdp.method);
      }, timeout);

      // Tag pending with transport for response routing (P2P screenshot race fix)
      const pending: PendingCdp = { resolve, reject, timer, _cdpTransport: usingDc ? 'dc' : 'ws' };
      this._pendingCdp.set(id, pending);

      // P2P path: wait for DC then send over DC. If DC not ready in 5s, fallback to WS.
      if (usingDc && p2p) {
        this._sendViaP2p(p2p, id, wsMsg).catch(() => {
          // Fallback already handled inside _sendViaP2p
        });
      } else {
        // WS path (fallback — used before P2P connects, when forced off,
        // or after a DC failure for this session). A synchronous throw means
        // the command never left this process: undo the pending entry and its
        // timer, otherwise the timer would later fire as a phantom timeout
        // and count toward `_onCommandTimeout`'s give-up streak.
        try {
          this._sendRaw(wsMsg);
        } catch (e) {
          clearTimeout(timer);
          this._pendingCdp.delete(id);
          reject(e as Error);
        }
      }
    });
  }

  /**
   * Attempt to send a CDP command via P2P DataChannel.
   * Falls back to WS on timeout or error.
   */
  private async _sendViaP2p(
    p2p: import('./webrtc.js').WebRTCTransport,
    id: number,
    wsMsg: Record<string, unknown>,
  ): Promise<void> {
    try {
      // Wait for DC readiness with 5s timeout (prevents startup-race where
      // CDP goes over WS before DataChannel opens, congesting the WS and
      // starving the heartbeat ping -> false 4002 timeout).
      await Promise.race([
        p2p.waitForDcOpen(),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('P2P DC timeout')), 5000)
        ),
      ]);

      // DC ready — send CDP over DataChannel
      await p2p.sendCdp({
        session_id: this.sessionId,
        id,
        method: wsMsg.method as string,
        params: wsMsg.params as Record<string, unknown>,
      });
    } catch {
      // Fallback to WS if P2P send fails (timeout or DC error)
      this._p2pFallback = true;
      const pending = this._pendingCdp.get(id);
      if (pending) {
        pending._cdpTransport = 'ws';
      }
      try {
        this._sendRaw(wsMsg);
      } catch (e) {
        // Same as the WS path in send(): a sync throw means the command was
        // never sent — clear its pending entry and timer, fail the caller now.
        const p = this._pendingCdp.get(id);
        if (p) {
          clearTimeout(p.timer);
          this._pendingCdp.delete(id);
          p.reject(e as Error);
        }
      }
    }
  }

  // task 427 — per-call kill-switch. human=false bypasses humanizer timings
  // AND tells the extension to skip mouse-jitter via the `_ceki_raw` marker
  // (see cdp.ts). human=true forces humanizer; human undefined = session
  // default. Global env CEKI_HUMAN_DISABLE=1 nulls this._humanizer in the
  // constructor so all paths become raw.
  private _humanizeForCall(human?: boolean): Humanizer | null {
    if (human === false) return null;
    return this._humanizer;
  }

  /**
   * Navigate the active tab, then return the page body as a zerodom graph.
   *
   * `Page.navigate` only *starts* a navigation, so the raw HTML read right
   * after it is either the previous document or a half-built one. Waiting for
   * the new document and handing it to the same parser `page()` uses means a
   * caller gets the page's actionable content in one call — no second round
   * trip, and no raw `<html>/<head>` boilerplate in the result.
   *
   * `ok` reports whether the navigation actually landed: `Page.navigate` can
   * fail with `errorText` (`net::ERR_NAME_NOT_RESOLVED`) while still resolving,
   * and a failed navigation leaves the tab on `chrome-error://chromewebdata/`.
   * Both are checked, so `ok: false` always means the requested page did not
   * load. `url` is the document's real `location.href` after redirects, not the
   * URL that was asked for — a `http://wikipedia.org/` request lands on
   * `https://www.wikipedia.org/`, and downstream parsing depends on knowing
   * which one the graph describes.
   *
   * Pass `content: false` to keep the old `{url, frameId}` shape (and skip the
   * parse) — useful when the caller navigates several times and only reads the
   * graph once. Without the optional `@vexralabs/zerodom` package the
   * navigation still succeeds; the result then carries a `warning` instead of
   * `nodes`/`compact`.
   */
  async navigate(
    url: string,
    timeout = 30000,
    opts?: { human?: boolean; content?: boolean; viewportOnly?: boolean; solveChallenge?: boolean },
  ): Promise<Record<string, unknown>> {
    const h = this._humanizeForCall(opts?.human);
    if (h) await h.before('navigate');
    const raw = await this.send({ method: 'Page.navigate', params: { url } }, timeout) as Record<string, unknown>;
    if (h) await h.after('navigate');

    // The P2P DataChannel path nests the SW reply one level deeper here too.
    const result = _unwrapEvaluate(raw) ?? {};

    const nav: Record<string, unknown> = {
      ok: !result.errorText,
      frameId: result.frameId ? String(result.frameId) : undefined,
    };
    if (result.errorText) nav.errorText = String(result.errorText);

    // content: false buys the old cheap round trip — no load wait, no parse.
    if (opts?.content === false) {
      nav.url = String(result.url ?? url);
      return nav;
    }

    // The tab's real location, after redirects. Chrome leaves it on
    // chrome-error://chromewebdata/ when the navigation failed.
    await this._waitForLoad();
    const landedUrl = await this._currentLocation(timeout);
    const isErrorPage = landedUrl.startsWith('chrome-error://');
    if (isErrorPage) nav.ok = false;

    nav.url = landedUrl || String(result.url ?? url);
    if (isErrorPage) return nav;

    // Opt-in Cloudflare handling: nothing below runs unless explicitly asked,
    // so the default path makes zero extra CDP calls.
    if (opts?.solveChallenge === true) {
      const outcome = await this._resolveChallenge(timeout);
      if (outcome.solved) nav.challengeSolved = true;
    }

    try {
      const graph = await this._graphPayload({ url: nav.url as string, viewportOnly: opts?.viewportOnly, timeout });
      // nav wins: it carries the live location.href, while the graph's url is
      // whatever was passed in for the parse header.
      return { ...graph, ...nav };
    } catch (e) {
      // The page did load — a missing optional dependency or a page that
      // blanks its body must never turn a successful navigation into an error.
      return { ...nav, warning: (e as Error).message };
    }
  }

  /**
   * Classify the loaded page and, when it is a Cloudflare challenge, click
   * through it and re-check. `blocked` and `unknown` pages throw
   * {@link CloudflareChallengeError} with the matching `kind`; `ok` returns
   * `{solved: false}`.
   */
  private async _resolveChallenge(timeout: number): Promise<{ solved: boolean }> {
    let classified = await classifyPage(this, Math.min(timeout, 15000));
    if (classified.state === 'blocked') {
      throw new CloudflareChallengeError(classified.kind ?? 'ip');
    }
    if (classified.state === 'unknown') {
      throw new CloudflareChallengeError('unknown');
    }
    if (classified.state === 'ok') return { solved: false };

    // The caller's timeout doubles as the solve budget: a small one must
    // bound the click-through, not be stretched out.
    const solved = await solveChallengePage(this, Date.now() + timeout);
    if (!solved) {
      throw new CloudflareChallengeError('unknown', 'Cloudflare challenge not solved');
    }
    // The challenge resolves into a fresh document; wait for it to settle
    // before parsing, otherwise the DOM is still the challenge shell.
    await this._waitForLoad();

    // solveChallengePage reports success as soon as the page stops looking
    // like a challenge — a challenge that reloads into *another* challenge
    // passes that check. Re-classify so an interstitial is never returned as
    // content.
    classified = await classifyPage(this, Math.min(timeout, 15000));
    if (classified.state === 'blocked') {
      throw new CloudflareChallengeError(classified.kind ?? 'ip', 'Blocked by Cloudflare after solving');
    }
    if (classified.state === 'unknown') {
      throw new CloudflareChallengeError('unknown', 'Page state unreadable after solving');
    }
    if (classified.state === 'challenge') {
      throw new CloudflareChallengeError('unknown', 'Cloudflare challenge still present after solving');
    }
    return { solved: true };
  }

  /**
   * Try to clear a Cloudflare interstitial on the current page, without
   * navigating. Returns `{solved: true}` once the page reads back clean;
   * `blocked` refusals come back as `{solved: false, kind: 'ip'|'geo'|'verification'}`
   * instead of throwing, so a caller can inspect the refusal.
   */
  async solveChallenge(
    opts?: { timeout?: number },
  ): Promise<{ solved: boolean; kind?: 'ip' | 'geo' | 'verification' | 'unknown' }> {
    const timeout = opts?.timeout ?? 25000;
    const classified = await classifyPage(this, Math.min(timeout, 15000));
    if (classified.state === 'blocked') return { solved: false, kind: classified.kind ?? 'ip' };
    if (classified.state === 'unknown') return { solved: false, kind: 'unknown' };
    if (classified.state === 'ok') return { solved: true };

    const solved = await solveChallengePage(this, Date.now() + timeout);
    if (!solved) return { solved: false, kind: 'unknown' };
    const after = await classifyPage(this, Math.min(timeout, 15000));
    if (after.state === 'ok') return { solved: true };
    return { solved: false, kind: after.kind ?? 'unknown' };
  }

  /**
   * Wait for the document started by `Page.navigate` to finish loading.
   *
   * `Page.navigate` resolves as soon as Chrome accepts the navigation, and a
   * read at that moment can still see the *previous* document as `complete`.
   * So a `complete` reading only counts once we have either observed a
   * non-complete state (the new document started) or seen it three polls in a
   * row (~450 ms of stability) — which covers both slow and instant loads.
   * Pages that never fire `load` (long-poll, SPA with a hanging request) just
   * hit the cap; the graph is best-effort either way.
   *
   * The poll interval backs off from 150 ms to 500 ms: every poll is one relay
   * CDP command, and a flat 150 ms over the full 15 s would spend ~100 of the
   * 500-per-minute command budget on a page that may never finish loading.
   */
  private async _waitForLoad(maxWaitMs = 15000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    let sawLoading = false;
    let stableComplete = 0;
    let interval = 150;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, interval));
      interval = Math.min(Math.round(interval * 1.4), 500);
      let state: { rs?: string } | null = null;
      try {
        state = await this._evaluateValue(
          "(function(){return {rs:document.readyState};})()",
          5000,
        ) as { rs?: string } | null;
      } catch {
        // Execution context destroyed mid-navigation — the new document is on
        // its way, which is exactly the "loading" signal we want.
        sawLoading = true;
        continue;
      }
      if (!state || state.rs !== 'complete') {
        sawLoading = true;
        stableComplete = 0;
        continue;
      }
      if (sawLoading) return;
      stableComplete++;
      if (stableComplete >= 3) return;
    }
  }

  /** `Runtime.evaluate` → the JS value (no CDP envelope), for small probes. */
  private async _evaluateValue(expression: string, timeout = 30000): Promise<unknown> {
    const resp = await this.send({
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true },
    }, timeout) as Record<string, unknown>;
    return _unwrapEvaluate(resp)?.value;
  }

  /**
   * Live page → zerodom graph payload (`nodes`, `compact`, url, latency).
   *
   * Shared by {@link page} and {@link navigate} so both return the exact same
   * shape. Throws when zerodom is missing or the page has no HTML.
   */
  private async _graphPayload(opts: { url?: string; viewportOnly?: boolean; timeout?: number } = {}): Promise<Record<string, unknown>> {
    const { url, viewportOnly, timeout = 30000 } = opts;
    const zd = _loadZerodom();
    const html = await this._outerHtml(timeout);
    const graph = zd.parseHtml(html, url ?? 'about:blank', viewportOnly ?? false);

    const compact = graph.toCompactText();
    let nodes: Record<string, unknown>[] = [];
    let meta: Record<string, unknown> = {};
    try {
      const payload = JSON.parse(graph.toJson()) as Record<string, unknown>;
      meta = (payload.metadata ?? {}) as Record<string, unknown>;
      const raw = (payload.nodes ?? []) as Record<string, unknown>[];
      nodes = raw
        .filter((n) => n && typeof n.id === 'string')
        .map((n) => ({
          id: n.id, type: n.type, role: n.role, label: n.label,
          selector: n.selector, action: n.action, href: n.href,
        }));
    } catch {
      nodes = [];
    }
    return {
      ok: true,
      nodes,
      compact,
      url: (meta.url as string) ?? url ?? 'about:blank',
      parsingLatencyMs: meta.parsing_latency_ms ?? null,
    };
  }

  async click(x: number, y: number, opts?: { human?: boolean }): Promise<void> {
    const h = this._humanizeForCall(opts?.human);
    if (h) await h.before('click');

    const rawFlag: Record<string, unknown> = h === null ? { _ceki_raw: true } : {};
    await this.send({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x, y, button: 'left', clickCount: 1, ...rawFlag },
    });
    await this.send({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
    });

    this._lastPointer = [x, y];

    if (h) await h.after('click');
  }

  private async _sendKeystroke(char: string): Promise<void> {
    const mapping = keymapForChar(char);
    if (!mapping) {
      await this.send({ method: 'Input.insertText', params: { text: char } });
      return;
    }
    const { code, key, vk, needsShift } = mapping;
    if (needsShift) {
      await this.send({
        method: 'Input.dispatchKeyEvent',
        params: { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 },
      });
    }
    await this.send({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown', key, code, text: char,
        unmodifiedText: needsShift ? char.toLowerCase() : char,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(needsShift ? { modifiers: 8 } : {}),
      },
    });
    await this.send({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyUp', key, code,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(needsShift ? { modifiers: 8 } : {}),
      },
    });
    if (needsShift) {
      await this.send({
        method: 'Input.dispatchKeyEvent',
        params: { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 },
      });
    }
  }

  async type(text: string, opts?: { human?: boolean; selector?: string }): Promise<void> {
    // task 413 — typing humanizer moved into the extension. The SDK now
    // sends ONE Ceki.typeText command instead of N per-char dispatchKey
    // events, so long inputs no longer burn through the 500 cmd / 60s
    // relay cap and the inter-key delays land without WS jitter.
    //
    // task 4109 — anti-detect branching. For LONG text delivered into a
    // KNOWN selector, roll the dice against TYPE_PASTE_PROBABILITY and (if
    // the gate opens) route through the real-clipboard Ctrl+V path from
    // task 4098 instead of Ceki.typeText. Reasons this branch is gated on
    // both `selector` and length:
    //   - no selector => we don't know where to focus for the OS paste,
    //     so the per-char path (which types into current focus) is the
    //     only sane fallback;
    //   - short text has no rhythm-signature problem to begin with, and
    //     paste-events on short strings look weirder than per-key ones.
    // Humanizer before/after hooks still run around the paste path.
    const selector = opts?.selector;
    if (
      selector !== undefined
      && text.length > TYPE_PASTE_MIN_CHARS
      && Math.random() < TYPE_PASTE_PROBABILITY
    ) {
      const hPre = this._humanizeForCall(opts?.human);
      if (hPre) await hPre.before('type');
      await this._hotkeyPasteInto(selector, text);
      if (hPre) await hPre.after('type');
      return;
    }

    const h = this._humanizeForCall(opts?.human);
    if (h) {
      await h.before('type');

      // Re-click last pointer position to focus (kept on the SDK side so
      // pre-focus stays exactly as before; this is one command, not N).
      if (this._lastPointer) {
        const [px, py] = this._lastPointer;
        await this.send({
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 },
        });
        await this.send({
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 },
        });
      }
    }

    const human = h
      ? (['natural', 'careful'].includes(h.profile.name) ? h.profile.name : 'natural')
      : null;
    const params: Record<string, unknown> = { text, human };
    if (selector !== undefined) params.selector = selector;
    await this.send({ method: 'Ceki.typeText', params });

    if (h) {
      await h.after('type');
    }
  }

  async scroll(opts?: ScrollOptions & { human?: boolean }): Promise<void> {
    const x = opts?.x ?? 0;
    const y = opts?.y ?? 0;
    const deltaX = opts?.deltaX ?? 0;
    const deltaY = opts?.deltaY ?? -300;

    const h = this._humanizeForCall(opts?.human);
    if (h) await h.before('scroll');

    await this.send({
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseWheel', x, y, deltaX, deltaY },
    });

    this._lastPointer = [x, y];

    if (h) await h.after('scroll');
  }

  async screenshot(opts?: ScreenshotOptions): Promise<{ data: string } | Buffer> {
    const format = opts?.format ?? 'base64';
    const fullPage = opts?.fullPage ?? false;
    // CDP always uses 'png' by default; _cdpFormat permits 'jpeg' override (CLI use)
    const cdpFormat = opts?._cdpFormat ?? 'png';

    let clip: Record<string, unknown> | undefined;

    if (fullPage) {
      const metrics = await this.send({ method: 'Page.getLayoutMetrics' }) as Record<string, unknown>;
      const contentSize = metrics?.contentSize as Record<string, unknown> | undefined;
      if (contentSize) {
        const width = Number(contentSize.width ?? 1920);
        const height = Math.min(Number(contentSize.height ?? 1080), 16384);
        clip = { x: 0, y: 0, width, height, scale: 1 };
      }
    }

    const params: Record<string, unknown> = { format: cdpFormat };
    if (clip) params.clip = clip;

    const result = await this.send({ method: 'Page.captureScreenshot', params }) as Record<string, unknown>;
    // Same P2P DC envelope divergence as everywhere else — see _unwrapEvaluate.
    const data = String(_unwrapEvaluate(result)?.data ?? '');

    // encoding axis: 'png' format returns raw Buffer, 'base64' returns { data }
    if (format === 'png') {
      return Buffer.from(data, 'base64');
    }

    return { data };
  }

  async snapshot(): Promise<Snapshot> {
    const [ssResult, chatMessages] = await Promise.all([
      this.screenshot({ format: 'base64' }),
      this.chat.history({ since: this._lastSeenTs ?? undefined }),
    ]);

    const screenshotData = (ssResult as { data: string }).data;

    if (chatMessages.length > 0) {
      const lastMsg = chatMessages[chatMessages.length - 1];
      this._lastSeenTs = lastMsg.created_at;
      updateLastSeenTs(this.sessionId, this._lastSeenTs);
    }

    return {
      screenshot: screenshotData,
      chat: chatMessages,
      ts: new Date(),
    };
  }

  private async _outerHtml(timeout = 30000): Promise<string> {
    const resp = await this.send({
      method: 'Runtime.evaluate',
      params: { expression: 'document.documentElement.outerHTML', returnByValue: true },
    }, timeout) as Record<string, unknown>;
    const value = _unwrapEvaluate(resp)?.value;
    if (typeof value !== 'string' || !value) {
      throw new Error('page: Runtime.evaluate returned no outerHTML');
    }
    return value;
  }

  /**
   * Return a token-lean interaction graph of the current page (zerodom).
   *
   * Reduces the raw `outerHTML` to an ordered list of interactive nodes
   * (`[04] a 'Arts and Humanities'`), each mapped 1:1 to a CSS selector usable
   * with {@link act}. Roughly 60-90% fewer tokens than the raw HTML.
   */
  async page(opts: { url?: string; viewportOnly?: boolean; timeout?: number } = {}): Promise<Record<string, unknown>> {
    return this._graphPayload(opts);
  }

  /**
   * Execute an action on an interaction-graph node (`click[45]`, `fill[45]:text`).
   *
   * Resolves the node's CSS selector from a freshly parsed graph, dispatches
   * it over CDP, then returns the `+`/`-`/`~` diff of the re-rendered graph.
   */
  async act(node: string, value?: string, timeout = 30000): Promise<Record<string, unknown>> {
    const zd = _loadZerodom();

    // Parse "click[45]" | "fill[45]" | "fill[45]:text" | "45" | "node_45".
    let action: string | null = null;
    let nodeValue = value;
    let handle = node;
    if (node.includes('[')) {
      action = node.slice(0, node.indexOf('['));
      const rest = node.slice(node.indexOf('[') + 1);
      const bracketEnd = rest.indexOf(']');
      const idx = bracketEnd >= 0 ? rest.slice(0, bracketEnd) : rest;
      if (bracketEnd >= 0 && bracketEnd + 1 < rest.length) {
        const inline = rest.slice(bracketEnd + 1); // starts with ':'
        if (nodeValue === undefined) nodeValue = inline.startsWith(':') ? inline.slice(1) : inline;
      }
      handle = idx;
    }

    const html = await this._outerHtml(timeout);
    const graph = zd.parseHtml(html, 'about:blank');
    let rawNodes: Record<string, unknown>[] = [];
    try {
      const payload = JSON.parse(graph.toJson()) as Record<string, unknown>;
      rawNodes = (payload.nodes ?? []) as Record<string, unknown>[];
    } catch {
      rawNodes = [];
    }

    let idxNum: string | null = null;
    if (handle.startsWith('node_')) {
      idxNum = handle;
    } else {
      const digits = (handle.match(/\d/g) ?? []).join('');
      if (digits) idxNum = `node_${String(parseInt(digits, 10)).padStart(2, '0')}`;
    }
    const target = rawNodes.find((n) => n.id === idxNum);
    if (!target) throw new Error(`act: unknown node ${node!} (no such node on page)`);

    const selector = target.selector;
    const nodeAction = action ?? (target.action as string | undefined) ?? 'click';
    if (typeof selector !== 'string' || !selector) {
      throw new Error(`act: node ${node!} has no CSS selector`);
    }

    let expr: string | null = null;
    let skipEval = false;
    if (nodeAction === 'fill') {
      if (nodeValue === undefined) {
        throw new Error(`act: fill[..] for node ${node!} requires a value (fill[N]:"text" or value arg)`);
      }
      // Humanized fill: route through the extension's Ceki.typeText (real
      // keydown/keypress/keyup with per-key human timing, and the long-text
      // clipboard-paste branch for big inputs) instead of a bare el.value
      // set — so `action fill[N]` carries the same anti-bot disguise as
      // `ceki type`. The graph node's selector focuses the target element.
      try {
        await this.type(nodeValue, { selector: selector as string, human: true });
        skipEval = true;
      } catch {
        // fallback: direct value set + input/change so frameworks hear it
        const qs = JSON.stringify(selector);
        const v = JSON.stringify(nodeValue);
        expr =
          `(function(){var el=document.querySelector(${qs});if(!el)return{ok:false,error:'no element'};` +
          `el.focus();el.value=${v};` +
          `el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));` +
          `return{ok:true,value:el.value};})()`;
      }
    } else if (nodeAction === 'click') {
      const qs = JSON.stringify(selector);
      expr = `(function(){var el=document.querySelector(${qs});if(!el)return{ok:false,error:'no element'};` +
        `el.scrollIntoView({block:'center'});el.click();return{ok:true};})()`;
    } else if (nodeAction === 'js' || nodeAction === 'eval') {
      expr = value ?? '';
    } else {
      throw new Error(`act: unsupported action ${nodeAction!}`);
    }

    if (!skipEval && expr != null) {
      const resp = await this.send({
        method: 'Runtime.evaluate',
        params: { expression: expr, returnByValue: true },
      }, timeout) as Record<string, unknown>;
      const body = _unwrapEvaluate(resp) ?? {};
      const exc = body.exceptionDetails ?? resp?.exceptionDetails;
      if (exc) {
        throw new Error(`act: JS error on ${node!}: ${String((exc as {exception?: {description?: string}}).exception?.description ?? exc)}`);
      }
      const val = body.value;
      if (val && typeof val === 'object' && (val as {ok?: boolean}).ok === false) {
        throw new Error(`act: could not act on ${node!}: ${String((val as {error?: string}).error)}`);
      }
    }

    // Diff: re-render and compare.
    // Click may have started a navigation — the first re-read can hit a
    // transient empty document. Retry with a short settle pause; the diff
    // itself is best-effort and must never fail the action.
    let diff = '';
    let newHtml = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      try {
        newHtml = await this._outerHtml(timeout);
        if (newHtml) break;
      } catch {
        // transient during navigation — retry
      }
    }
    if (newHtml) {
      try {
        const newGraph = zd.parseHtml(newHtml, 'about:blank');
        diff = _diffCompact(graph.toCompactText(), newGraph.toCompactText());
      } catch {
        diff = '';
      }
    }
    return { ok: true, diff, nodes: rawNodes.length, url: await this._currentLocation(timeout) };
  }

  private async _currentLocation(timeout = 30000): Promise<string> {
    try {
      const resp = await this.send({
        method: 'Runtime.evaluate',
        params: { expression: 'location.href', returnByValue: true },
      }, timeout) as Record<string, unknown>;
      const v = _unwrapEvaluate(resp)?.value;
      return typeof v === 'string' ? v : '';
    } catch {
      return '';
    }
  }

  private static _detectMime(filename: string): string {
    // Lightweight extension→MIME table (browser-safe substitute for
    // `mime-types`, which imports node:path). Covers the file kinds the
    // upload path realistically sees; fallback is the generic binary type.
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const table: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
      pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
      json: 'application/json', xml: 'text/xml', html: 'text/html', htm: 'text/html',
      zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
      doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
    };
    return table[ext] || 'application/octet-stream';
  }

  async upload(
    selector: string,
    source: string | Buffer,
    filename?: string,
    mime?: string,
  ): Promise<{ ok: boolean; filename: string; size: number }> {
    let buf: Buffer;
    let resolvedFilename: string;

    if (typeof source === 'string') {
      const fs = await import('node:fs');
      const path = await import('node:path');
      buf = fs.readFileSync(source);
      resolvedFilename = filename ?? path.basename(source);
    } else {
      buf = Buffer.isBuffer(source) ? source : Buffer.from(source);
      resolvedFilename = filename ?? 'file';
    }

    const mimeType = mime ?? Browser._detectMime(resolvedFilename);
    console.info(`upload: file=${resolvedFilename} mime=${mimeType} size=${buf.length}`);

    const b64 = buf.toString('base64');
    const size = buf.length;

    const expression = `
      (function() {
        var input = document.querySelector(${JSON.stringify(selector)});
        if (!input) return JSON.stringify({ok: false, error: 'Element not found'});
        var b64 = ${JSON.stringify(b64)};
        var binary = atob(b64);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        var file = new File([bytes], ${JSON.stringify(resolvedFilename)}, {type: ${JSON.stringify(mimeType)}});
        var dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', {bubbles: true}));
        return JSON.stringify({ok: true, filename: ${JSON.stringify(resolvedFilename)}, size: ${size}});
      })()
    `.trim();

    const result = await this.send({
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true },
    }) as Record<string, unknown>;

    const resultObj = _unwrapEvaluate(result);

    try {
      await this.send({
        method: 'Input.dispatchKeyEvent',
        params: { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      });
      await this.send({
        method: 'Input.dispatchKeyEvent',
        params: { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      });
    } catch {
      // ignore — best-effort dialog dismiss
    }

    if (resultObj?.value) {
      return JSON.parse(String(resultObj.value)) as { ok: boolean; filename: string; size: number };
    }
    return { ok: true, filename: resolvedFilename, size };
  }

  /**
   * Dispatch a `Ctrl+<key>` hotkey as `keyDown`+`keyUp` via CDP.
   *
   * `modifiers=2` is Chromium's bitmask for Control. Both `keyDown` and `keyUp`
   * are required because the browser's clipboard shortcuts only trigger on a
   * full press cycle. Shared by `copy()` (Ctrl+C) and `paste()` (Ctrl+C on the
   * seed textarea, Ctrl+V on the target).
   */
  private async _dispatchHotkey(key: string, code: string): Promise<void> {
    const vk = key.toUpperCase().charCodeAt(0);
    const base = {
      modifiers: 2,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    };
    await this.send({
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyDown', ...base },
    });
    await this.send({
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyUp', ...base },
    });
  }

  /**
   * Copy the current window selection into the OS clipboard, return it.
   *
   * Reads the selection via `Runtime.evaluate` (`window.getSelection().toString()`)
   * so the caller still gets a return value, then dispatches a synthetic
   * `Ctrl+C` via `Input.dispatchKeyEvent` — that is the step that actually
   * flips the OS clipboard. Verified against real headed Chromium in contract
   * task 4098.
   *
   * We read the selection before Ctrl+C rather than reading it back from the
   * clipboard because the main-mode CDP allowlist forbids `navigator.clipboard`
   * and `document.execCommand('paste')` is dead in modern Chromium, so no JS
   * read-back path exists. Reading the selection directly is cheap and exact.
   *
   * @returns The selection text (`""` when nothing is selected). The OS
   * clipboard is flipped as a side effect regardless of the return.
   */
  async copy(): Promise<string> {
    const res = await this.send({
      method: 'Runtime.evaluate',
      params: { expression: 'window.getSelection().toString()', returnByValue: true },
    }) as Record<string, unknown>;
    const resultObj = _unwrapEvaluate(res);
    const v = resultObj?.value;
    const selection = typeof v === 'string' ? v : '';
    await this._dispatchHotkey('c', 'KeyC');
    return selection;
  }

  /**
   * Put `text` into the OS clipboard, focus `selector`, then Ctrl+V it in.
   *
   * Real system-clipboard paste: a temporary offscreen `<textarea>` is created
   * and selected, then a synthetic `Ctrl+C` flips the OS clipboard to `text`.
   * The temp element is removed, the target element is focused, and a synthetic
   * `Ctrl+V` fires — which dispatches a real `ClipboardEvent` (the `paste`
   * handler plus an `input` event with `inputType='insertFromPaste'`).
   * Verified against real headed Chromium in contract task 4098.
   *
   * Both `selector` and `text` are JSON-escaped when interpolated into the
   * `Runtime.evaluate` expression — quotes, backticks, backslashes, newlines,
   * and unicode are safe.
   *
   * @param selector CSS selector for the target input / textarea /
   *   contentEditable / any focusable element.
   * @param text Arbitrary string to paste. Empty string is allowed; it seeds
   *   an empty clipboard and Ctrl+V still fires the `paste` event.
   */
  /**
   * Real system-clipboard paste of `text` into `selector`.
   *
   * Shared 6-CDP-call sequence (from task 4098):
   *   1. Runtime.evaluate — build offscreen `<textarea>`, set value, focus+select
   *   2. Input.dispatchKeyEvent keyDown `c` (Ctrl+C — flips OS clipboard)
   *   3. Input.dispatchKeyEvent keyUp   `c`
   *   4. Runtime.evaluate — remove temp element, focus target selector
   *   5. Input.dispatchKeyEvent keyDown `v` (Ctrl+V — fires paste event)
   *   6. Input.dispatchKeyEvent keyUp   `v`
   *
   * Both `selector` and `text` are JSON-escaped when interpolated — quotes,
   * backticks, backslashes, newlines, and unicode are safe.
   *
   * Called by {@link paste} (public API) and {@link type} (task 4109
   * anti-detect branch for long text). Extracting keeps the two callers
   * wire-identical.
   */
  private async _hotkeyPasteInto(selector: string, text: string): Promise<void> {
    const textLit = JSON.stringify(text);
    const seedExpr =
      "(function(){" +
      "var __ceki_tmp__=document.createElement('textarea');" +
      "__ceki_tmp__.id='__ceki_paste_tmp__';" +
      "__ceki_tmp__.style.cssText='position:fixed;left:-9999px;top:0;opacity:0';" +
      `__ceki_tmp__.value=${textLit};` +
      "document.body.appendChild(__ceki_tmp__);" +
      "__ceki_tmp__.focus();__ceki_tmp__.select();" +
      "})()";
    await this.send({
      method: 'Runtime.evaluate',
      params: { expression: seedExpr },
    });
    await this._dispatchHotkey('c', 'KeyC');

    const selectorLit = JSON.stringify(selector);
    const cleanupFocusExpr =
      "(function(){" +
      "var t=document.getElementById('__ceki_paste_tmp__');" +
      "if(t)t.remove();" +
      `var el=document.querySelector(${selectorLit});` +
      "el.focus();" +
      "})()";
    await this.send({
      method: 'Runtime.evaluate',
      params: { expression: cleanupFocusExpr },
    });
    await this._dispatchHotkey('v', 'KeyV');
  }

  async paste(selector: string, text: string): Promise<void> {
    await this._hotkeyPasteInto(selector, text);
  }

  async switchTab(): Promise<void> {
    this._sendRaw({ type: 'switch_tab', session_id: this.sessionId });
  }

  /**
   * Send a raw native-input event to the rented browser.
   *
   * The payload uses the canvas's canonical shape:
   *   { type: 'mouse'|'keyboard'|'touch', action: 'move'|'down'|'up'|'click'|'wheel'|'keydown'|'keyup'|'keypress', x?, y?, button?, key?, keyCode?, deltaX?, deltaY?, modifiers?, timestamp? }
   *
   * We convert it into CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`
   * commands and send them through `send()` — the single transport-agnostic
   * path (P2P ceki-cmd DC when the session chose P2P, signaling WS otherwise).
   * The extension accepts CDP input on BOTH transports, so a custom
   * `{type:'mouse'}` DC-only wire format is not needed anymore.
   */
  async sendInput(payload: Record<string, unknown>): Promise<void> {
    for (const cdp of toCdpInputCommands(payload)) {
      // `_ceki_instant` — this is live canvas input: a human is already
      // moving their own mouse/keyboard, so the extension's mouse trajectory
      // humanizer (which delays the press by 0.5-1.5s and lets the release
      // overtake it) must be skipped. Unlike `_ceki_raw`, it only bypasses
      // the synthetic trajectory; the extension strips the marker before
      // forwarding to CDP.
      //
      // Deliberately set here rather than in toCdpInputCommands(): that
      // converter stays a pure payload → CDP mapping (its contract is shared
      // with callers that may want the plain commands). The humanized agent
      // API (click/type/scroll/navigate/press) goes through send() and must
      // stay WITHOUT the marker — there the humanizer is the feature.
      const params = { ...(cdp.params ?? {}), _ceki_instant: true };
      // Fire-and-forget: input must not stall on a CDP response round-trip
      // (each click/move would otherwise wait on a pending CDP + 30s timer,
      // queuing up fast user input and making the webmor feel laggy). Route
      // through the session's chosen transport — same as send() does.
      await this._sendInputNoWait(cdp.method, params);
    }
  }

  /**
   * Fire-and-forget CDP input command on the session's chosen transport.
   * Unlike send(), no pending entry / no response wait — the extension
   * executes Input.dispatch* and does not need an ack for input.
   * The command still carries an `id` because the extension's P2P DC handler
   * only routes messages with `id != null` to the CDP path; we just never
   * register a pending promise for the response.
   */
  private async _sendInputNoWait(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const id = this._cdpCounter++;
    const p2p = this._client.p2pFor(this.sessionId);
    if (p2p && !this._p2pFallback) {
      // P2P chosen — send over the ceki-cmd DC (sendCdp is fire-and-forget).
      await p2p.sendCdp({
        session_id: this.sessionId,
        id,
        method,
        params,
      }).catch(() => {});
    } else {
      // WS transport — fire-and-forget via signaling WS (no pending).
      try {
        this._client._wsSend({
          type: 'cdp',
          session_id: this.sessionId,
          id,
          method,
          params,
        });
      } catch {
        // input is best-effort — ignore WS-not-connected
      }
    }
  }

  async configure(opts: {
    maskingMode?: boolean;
    fingerprint?: boolean | Record<string, unknown>;
    profile?: import('./types.js').VaultProfile;
    /**
     * Route this rental through a proxy. `null` clears the per-rent override
     * and restores whatever config the extension had before; omitting the key
     * leaves the current route untouched.
     *
     * Set it before the first navigation: the profile is warmed against one
     * egress IP, and swapping mid-session leaves cookies/fingerprint tied to
     * an address that no longer matches.
     */
    proxy?: import('./types.js').ProxyConfig | null;
  }): Promise<void> {
    const msg: Record<string, unknown> = {
      type: 'session.configure',
      session_id: this.sessionId,
    };
    if (opts.maskingMode !== undefined) msg.masking_mode = opts.maskingMode;
    if (opts.fingerprint !== undefined) msg.fingerprint = opts.fingerprint;
    if (opts.profile !== undefined) msg.profile = opts.profile;
    // `null` is meaningful here — it means "clear", so a truthiness check would
    // silently drop it and leave the previous proxy in place.
    if (opts.proxy !== undefined) msg.proxy = opts.proxy;
    // session.configure is a CONTROL message. The legacy front sent it over the
    // ceki-cmd DC once the channel opened (the extension's p2p-manager applies
    // the vault profile with a navigation barrier so cookies land before the
    // first request). Sending it over the signaling WS also works, but the DC
    // path is the canonical one and applies cookies with the vault barrier —
    // route it through the session's chosen transport, like sendInput does.
    const p2p = this._client.p2pFor(this.sessionId);
    if (p2p && !this._p2pFallback) {
      await p2p.sendCdp(msg).catch(() => {});
    } else {
      this._sendRaw(msg);
    }
  }

  async close(timeout = 10000): Promise<void> {
    if (this._endedReason) return;

    this._sendRaw({
      type: 'session.end',
      session_id: this.sessionId,
      reason: 'user_stop',
    });

    await Promise.race([
      this._ended,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new TimeoutError('Close timed out')), timeout)
      ),
    ]).catch(() => {
      // If timed out, force cleanup
    });

    this._cleanup();
  }

  async release(timeout?: number): Promise<void> {
    return this.close(timeout);
  }

  async waitUntilEnded(): Promise<string> {
    return this._ended;
  }

  onEvent(cb: EventHandler): void {
    this._eventHandlers.push(cb);
  }

  onTabOpened(cb: TabHandler): void {
    this._tabHandlers.push(cb);
  }

  onProviderDisconnected(cb: VoidHandler): void {
    this._disconnectHandlers.push(cb);
  }

  onProviderReconnected(cb: VoidHandler): void {
    this._reconnectHandlers.push(cb);
  }

  onUserEvent(cb: UserEventHandler): void {
    this._userEventHandlers.push(cb);
  }

/**
   * Register a callback that receives screencast video frames.
   *
   * Frames arrive on the P2P `ceki-capture` data channel — the extension
   * intercepts `Page.startScreencast` and streams frames there via its capture
   * bridge instead of emitting CDP `Page.screencastFrame` events. Each
   * callback is invoked with the raw capture frame dict:
   *
   *   { type: 'video-frame', data: '<base64 jpeg>', width?, height?, timestamp? }
   *
   * Frames that exceed the chunk threshold arrive as `capture-chunk`
   * fragments and are reassembled transparently before delivery.
   */
  onCaptureFrame(cb: CaptureFrameHandler): void {
    this._captureFrameHandlers.push(cb);
  }

  /**
   * Start streaming video frames to the `onCaptureFrame` callbacks.
   *
   * Sends `Page.startScreencast` (intercepted by the extension and served by
   * its capture bridge). Supported params mirror CDP:
   * maxWidth, maxHeight, quality, everyNthFrame, maxFrameRate.
   */
  async startScreencast(params?: ScreencastOptions): Promise<unknown> {
    return this.send({ method: 'Page.startScreencast', params: params ?? {} });
  }

  /** Stop the screencast stream (sends `Page.stopScreencast`). */
  async stopScreencast(): Promise<unknown> {
    return this.send({ method: 'Page.stopScreencast' });
  }

  /** Register a callback for download events (download-meta / download-chunk). */
  onDownload(cb: DownloadHandler): void {
    this._downloadHandlers.push(cb);
  }

  // --- Captcha / human action ---

  private _apiHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this._apiKey}`,
      'Content-Type': 'application/json',
    };
    const basicAuth = this._basicAuth;
    if (basicAuth) {
      const encoded = Buffer.from(`${basicAuth[0]}:${basicAuth[1]}`).toString('base64');
      headers['X-Basic-Auth'] = `Basic ${encoded}`;
    }
    return headers;
  }

  async requestCaptcha(opts?: CaptchaOptions): Promise<CaptchaResult> {
    let acceptanceTimeout = opts?.acceptanceTimeout ?? 60;
    let completionTimeout = opts?.completionTimeout ?? 120;
    const autoAccept = opts?.autoAccept ?? true;

    if (acceptanceTimeout < 30) throw new Error('acceptanceTimeout must be >= 30 seconds');
    if (completionTimeout < 30) throw new Error('completionTimeout must be >= 30 seconds');

    acceptanceTimeout = Math.min(acceptanceTimeout, 300);
    completionTimeout = Math.min(completionTimeout, 600);

    const { id: childEventId } = await this._createCaptchaEvent(acceptanceTimeout, completionTimeout);
    const completionDeadline = Date.now() + completionTimeout * 1000;

    const buffer: Record<string, unknown>[] = [];
    let waiter: ((action: Record<string, unknown>) => void) | null = null;

    this.chat._actionCallbacks.set(childEventId, (action) => {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(action);
      } else {
        buffer.push(action);
      }
    });

    const nextAction = (timeoutMs: number): Promise<Record<string, unknown>> => {
      if (buffer.length > 0) return Promise.resolve(buffer.shift()!);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error('timeout'));
        }, timeoutMs);
        waiter = (action) => {
          clearTimeout(timer);
          resolve(action);
        };
      });
    };

    const cleanup = () => {
      this.chat._actionCallbacks.delete(childEventId);
      waiter = null;
    };

    const makeResult = async (
      data: Record<string, unknown>,
      solved: boolean,
    ): Promise<CaptchaResult> => {
      const correctionId = data.correction_id != null ? Number(data.correction_id) : null;
      const proofMessageId = data.proof_message_id != null ? String(data.proof_message_id) : null;
      let voted = false;

      const result: CaptchaResult = {
        solved,
        proofMessageId,
        cancelReason: null,
        childEventId,
        correctionId,
        acceptWork: async () => {
          if (voted) return;
          if (!correctionId) throw new CaptchaError('no correction_id — provider has not proposed completion');
          voted = true;
          await fetch(`${this._client._apiUrl}/api/agent/kal/event/${childEventId}/vote`, {
            method: 'POST',
            headers: this._apiHeaders(),
            body: JSON.stringify({ ids: [correctionId], vote: true }),
          });
        },
        rejectWork: async (reason?: string) => {
          if (voted) return;
          if (!correctionId) throw new CaptchaError('no correction_id — provider has not proposed completion');
          voted = true;
          const body: Record<string, unknown> = { ids: [correctionId], vote: false };
          if (reason) body.reason = reason;
          await fetch(`${this._client._apiUrl}/api/agent/kal/event/${childEventId}/vote`, {
            method: 'POST',
            headers: this._apiHeaders(),
            body: JSON.stringify(body),
          });
        },
      };

      if (autoAccept && solved && correctionId) {
        await new Promise<void>(r => setTimeout(r, 2000));
        await result.acceptWork();
      }

      return result;
    };

    let accepted = false;

    try {
      // Phase 1: wait for acceptance
      const acceptDeadline = Date.now() + acceptanceTimeout * 1000;
      while (true) {
        const remaining = acceptDeadline - Date.now();
        if (remaining <= 0) throw new Error('timeout');
        const action = await nextAction(remaining);
        const kind = String(action.kind ?? '');
        const data = (action.data ?? {}) as Record<string, unknown>;

        if (kind === 'human_action_accepted') {
          accepted = true;
          break;
        }
        if (kind === 'human_action_completed') {
          cleanup();
          return await makeResult(data, true);
        }
        if (kind === 'human_action_failed' || kind === 'human_action_declined' || kind === 'human_action_withdrew') {
          cleanup();
          return {
            solved: false,
            proofMessageId: null,
            cancelReason: kind.replace('human_action_', ''),
            childEventId,
            correctionId: null,
            acceptWork: async () => {},
            rejectWork: async () => {},
          };
        }
      }

      // Phase 2: wait for completion
      while (true) {
        const remaining = completionDeadline - Date.now();
        if (remaining <= 0) throw new Error('timeout');
        const action = await nextAction(remaining);
        const kind = String(action.kind ?? '');
        const data = (action.data ?? {}) as Record<string, unknown>;

        if (kind === 'human_action_completed') {
          cleanup();
          return await makeResult(data, true);
        }
        if (kind === 'human_action_failed' || kind === 'human_action_withdrew') {
          cleanup();
          return {
            solved: false,
            proofMessageId: null,
            cancelReason: kind.replace('human_action_', ''),
            childEventId,
            correctionId: null,
            acceptWork: async () => {},
            rejectWork: async () => {},
          };
        }
      }
    } catch {
      cleanup();
      const phase = accepted ? 'completion' : 'acceptance';
      await this._expireCaptchaEvent(childEventId);
      throw new CaptchaTimeoutError(phase);
    }
  }

  private async _createCaptchaEvent(acceptanceTimeout: number, completionTimeout: number): Promise<{ id: number; amount: number }> {
    const body = {
      acceptance_deadline_at: Math.floor(acceptanceTimeout),
      completion_deadline_at: Math.floor(completionTimeout),
    };

    const resp = await fetch(`${this._client._apiUrl}/api/agent/sessions/${this._eventId}/captcha-request`, {
      method: 'POST',
      headers: this._apiHeaders(),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(`Captcha request failed: ${resp.status}`);
    }
    const result = await resp.json() as { id: number; amount: number };
    if (!result.id) throw new Error('Captcha request did not return an id');
    return { id: result.id, amount: result.amount };
  }

  private async _expireCaptchaEvent(childEventId: number): Promise<void> {
    try {
      await fetch(`${this._client._apiUrl}/api/agent/kal/event/${childEventId}`, {
        method: 'PATCH',
        headers: this._apiHeaders(),
        body: JSON.stringify({ status_id: 777 }),
      });
    } catch { /* best effort */ }
  }

  // --- Internal handlers called by Client dispatch ---

  /** @internal */
  _onCdpResponse(msg: Record<string, unknown>, source?: 'ws' | 'dc'): void {
    const id = Number(msg.id);
    const pending = this._pendingCdp.get(id);
    if (!pending) return;

    // P2P screenshot race fix: when a command was sent via DC (ceki-cmd data
    // channel), the relay also echoes a WS cdp_response that races ahead
    // but has empty result for large payloads (screenshot). Skip the WS echo
    // and wait for the DC response with full data.
    //
    // `source` is passed explicitly from the dispatcher:
    //   - 'ws' — from WebSocket relay (WS echo, skip if DC-sent)
    //   - 'dc' — from P2P DataChannel (always process)
    // Fallback heuristic when source is omitted (defensive):
    //   msg.type === 'cdp_response' — set only by relay WS echo
    const transport = pending._cdpTransport ?? 'ws';
    const isFromWs = source === 'ws' || (!source && String(msg.type) === 'cdp_response');
    if (transport === 'dc' && isFromWs) {
      return;
    }

    clearTimeout(pending.timer);
    this._pendingCdp.delete(id);
    this._failedCommands = 0;

    // Two error envelopes exist: the relay WS echo says `{ok: false, error}`,
    // while the extension's P2P DataChannel reply is `{type:'cdp-response',
    // id, error}` with NO `ok` field. Reading only `ok === false` treated a
    // DC failure (blocked method, no_session, cdp_unrecoverable) as success
    // and resolved `null` — a silent wrong answer that depended on transport.
    const error = msg.error as Record<string, unknown> | undefined;
    if (msg.ok === false || error != null) {
      pending.reject(new Error(String(error?.message ?? error?.code ?? 'CDP error')));
    } else {
      pending.resolve(msg.result ?? null);
    }
  }

  /** @internal */
  _onCdpEvent(msg: Record<string, unknown>): void {
    const method = String(msg.method ?? '');
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // task 10135 — surface Browser.downloadWillBegin / Browser.downloadProgress
    // to consumers via onDownload(). Also forward synthetic Ceki.downloadMeta /
    // Ceki.downloadChunk (body-transfer chunks sent by extension).
    if (
      method === 'Browser.downloadWillBegin' ||
      method === 'Browser.downloadProgress' ||
      method === 'Ceki.downloadMeta' ||
      method === 'Ceki.downloadChunk'
    ) {
      for (const h of this._downloadHandlers) {
        try { h(params); } catch { /* handler errors should not break dispatch */ }
      }
    }

    for (const h of this._eventHandlers) {
      try {
        h(method, params);
      } catch {
        // handler errors should not break dispatch
      }
    }
  }

  /** @internal */
  _onCaptureData(msg: Record<string, unknown>): void {
    // Only video-frame messages are frames — video-stopped / screenshot
    // messages that also travel on the capture DC are ignored here.
    if (String(msg.type) !== 'video-frame') return;
    for (const h of this._captureFrameHandlers) {
      try {
        h(msg);
      } catch {
        // handler errors should not break dispatch
      }
    }
  }

  /** @internal */
  _onTabOpened(msg: Record<string, unknown>): void {
    const url = String(msg.url ?? '');
    for (const h of this._tabHandlers) {
      try {
        h(url);
      } catch {
        // handler errors should not break dispatch
      }
    }
  }

  /**
   * @internal Mark this rental dead without a relay message.
   *
   * Used when the client cannot reach the relay at all, so no `session.ended`
   * will ever arrive: waiters and pending commands must still be released.
   */
  /** @internal */
  _markEnded(reason: string): void {
    if (this._endedReason) return;
    this._endedReason = reason;
    this._resolveEnded(reason);
    this._rejectAllPending(new SessionEnded(reason));
    this._cleanup();
  }

  /** @internal Count a command timeout and give up if the streak is hopeless. */
  /** @internal */
  _onCommandTimeout(method: string): void {
    if (this._endedReason) return;
    this._failedCommands += 1;
    if (this._failedCommands < MAX_FAILED_COMMANDS_BEFORE_GIVING_UP) return;
    console.warn(
      `client: ${this._failedCommands} commands in a row timed out on session ${this.sessionId} (last: ${method}) — ending it`,
    );
    this._client._abandonSession('commands_unreachable', this.sessionId);
  }

  /** @internal */
  _onSessionEnded(msg: Record<string, unknown>): void {
    const reason = String(msg.reason ?? 'unknown');
    this._endedReason = reason;
    this._resolveEnded(reason);
    this._rejectAllPending(new SessionEnded(reason));
    this._cleanup();
  }

  /** @internal */
  _onProviderDisconnected(): void {
    for (const h of this._disconnectHandlers) {
      try { h(); } catch { /* ignore */ }
    }
  }

  /** @internal */
  _onProviderReconnected(): void {
    for (const h of this._reconnectHandlers) {
      try { h(); } catch { /* ignore */ }
    }
  }

  /** @internal */
  _onError(msg: Record<string, unknown>): void {
    const reason = String(msg.reason ?? msg.message ?? 'unknown error');
    this._endedReason = reason;
    this._resolveEnded(reason);
    this._rejectAllPending(new SessionEnded(reason));
    this._cleanup();
  }

  /** @internal */
  _onUserEvents(msg: Record<string, unknown>): void {
    const events = (msg.events ?? []) as Record<string, unknown>[];
    for (const h of this._userEventHandlers) {
      try { h(events); } catch { /* ignore */ }
    }
  }

  /** @internal */
  _onChatMessage(payload: Record<string, unknown>): void {
    this.chat._onMessage(payload);
  }

  /** @internal */
  _onChatRead(payload: Record<string, unknown>): void {
    this.chat._onRead(payload);
  }

  /** @internal */
  _onChatSendAck(msg: Record<string, unknown>): void {
    this.chat._onSendAck(msg);
  }

  /** @internal */
  _onChatSendError(msg: Record<string, unknown>): void {
    this.chat._onSendError(msg);
  }

  private _rejectAllPending(err: Error): void {
    for (const [id, pending] of this._pendingCdp) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pendingCdp.clear();
  }

  /**
   * Drop all in-flight CDP commands without rejecting them.
   *
   * Used on background-tab return: while the tab was hidden the browser
   * throttled setTimeout, so a command's 30s timer did not fire and its
   * response may have been lost (or the request never made it out over a
   * throttled channel). Left in `_pendingCdp`, those entries stay until the
   * throttled timer eventually runs — meanwhile the id counter keeps
   * incrementing and, worse, a late response for a stale id can be routed to
   * a newly-reused slot. Dropping them clears the timers (preventing the
   * eventual 30s TimeoutError) and empties the map so fresh commands after
   * return are clean. Unlike `_rejectAllPending` we do NOT reject: the callers
   * (fire-and-forget input, keyboard sync) already treat no-ack as fine, and
   * rejecting can surface spurious errors to the canvas.
   */
  dropPendingCdp(): void {
    for (const [id, pending] of this._pendingCdp) {
      clearTimeout(pending.timer);
    }
    this._pendingCdp.clear();
  }

  private _cleanup(): void {
    this._client._activeBrowsers.delete(this.sessionId);
  }
}

// ── Canvas input → CDP converter ────────────────────────────────────────
// The canvas sends native input in a compact wire shape (same as the old
// extension InputHandler). Convert it to CDP Input.dispatch* commands and
// ship them through send() so input works on ANY transport (P2P DC or WS).
// Mirrors src/offscreen/input-handler.ts in the extension 1:1.

interface CdpInputCommand { method: string; params?: Record<string, unknown> }

function isPrintableChar(key: string): boolean {
  if (key.length !== 1) return false;
  const c = key.charCodeAt(0);
  return (c >= 0x20 && c <= 0x7e) || c >= 0xa0;
}

function buildModifiers(modifiers?: unknown): number {
  if (!modifiers) return 0;
  if (typeof modifiers === 'number') return modifiers as number;
  const m = modifiers as Record<string, boolean>;
  let result = 0;
  if (m.ctrl) result |= 1; // 1 = Ctrl
  if (m.alt) result |= 2;  // 2 = Alt
  if (m.shift) result |= 4; // 4 = Shift
  if (m.meta) result |= 8; // 8 = Meta
  return result;
}

function mapMouseButton(button: number): 'left' | 'middle' | 'right' | 'back' | 'forward' {
  switch (button) {
    case 0: return 'left';
    case 1: return 'middle';
    case 2: return 'right';
    case 3: return 'back';
    case 4: return 'forward';
    default: return 'left';
  }
}

const KEY_MAP: Record<string, string> = {
  Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  Escape: 'Escape', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
};

const KEYCODE_MAP: Record<number, string> = {
  13: 'Enter', 9: 'Tab', 8: 'Backspace', 46: 'Delete', 27: 'Escape',
  38: 'ArrowUp', 40: 'ArrowDown', 37: 'ArrowLeft', 39: 'ArrowRight',
  112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6',
  118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12',
};

function mapKeyCode(keyCode: number): string {
  return KEYCODE_MAP[keyCode] || `Key${String.fromCharCode(keyCode)}`;
}

export function toCdpInputCommands(payload: Record<string, unknown>): CdpInputCommand[] {
  const type = String(payload.type ?? '');
  const action = String(payload.action ?? '');
  const x = Number(payload.x ?? 0);
  const y = Number(payload.y ?? 0);
  const button = Number(payload.button ?? 0);
  const clickCount = Number(payload.clickCount ?? 1);
  const modifiers = buildModifiers(payload.modifiers);
  const out: CdpInputCommand[] = [];

  const mouseCmd = (t: string, extra: Record<string, unknown> = {}): CdpInputCommand => ({
    method: 'Input.dispatchMouseEvent',
    params: { type: t, x, y, modifiers, ...extra },
  });

  const keyCmd = (t: string, extra: Record<string, unknown> = {}): CdpInputCommand => {
    const key = String(payload.key ?? '');
    const keyCode = Number(payload.keyCode ?? 0);
    const isAccelerator = (modifiers & 6) !== 0; // 2=Ctrl, 4=Meta
    const params: Record<string, unknown> = {
      type: t,
      key: KEY_MAP[key] || key,
      code: mapKeyCode(keyCode),
      windowsVirtualKeyCode: keyCode,
      modifiers,
      ...extra,
    };
    if (t === 'keyDown' && isPrintableChar(key) && !isAccelerator) {
      params.text = key;
      params.unmodifiedText = key;
    }
    return { method: 'Input.dispatchKeyEvent', params };
  };

  switch (type) {
    case 'mouse':
    case 'touch': {
      switch (action) {
        case 'move':
          out.push(mouseCmd('mouseMoved', { button: 'left' }));
          break;
        case 'down':
          out.push(mouseCmd('mousePressed', { button: mapMouseButton(button), clickCount }));
          break;
        case 'up':
          out.push(mouseCmd('mouseReleased', { button: mapMouseButton(button), clickCount }));
          break;
        case 'click':
          out.push(
            mouseCmd('mousePressed', { button: mapMouseButton(button), clickCount }),
            mouseCmd('mouseReleased', { button: mapMouseButton(button), clickCount }),
          );
          break;
        case 'wheel':
          out.push(mouseCmd('mouseWheel', {
            deltaX: Number(payload.deltaX ?? 0),
            deltaY: Number(payload.deltaY ?? 0),
            deltaZ: Number(payload.deltaZ ?? 0),
          }));
          break;
      }
      break;
    }
    case 'keyboard': {
      switch (action) {
        case 'keydown': {
          const key = String(payload.key ?? '');
          const keyCode = Number(payload.keyCode ?? 0);
          const isAccelerator = (modifiers & 6) !== 0;
          out.push(keyCmd(isAccelerator ? 'rawKeyDown' : 'keyDown'));
          break;
        }
        case 'keyup':
          out.push(keyCmd('keyUp'));
          break;
        case 'keypress': {
          const key = String(payload.key ?? '');
          const keyCode = Number(payload.keyCode ?? 0);
          const isAccelerator = (modifiers & 6) !== 0;
          out.push(
            keyCmd(isAccelerator ? 'rawKeyDown' : 'keyDown'),
            keyCmd('keyUp'),
          );
          break;
        }
      }
      break;
    }
  }
  return out;
}

/** Best-effort line diff of two compact graph texts (`+`/`-`/`~`). */
export function _diffCompact(before: string, after: string): string {
  const b = before.split('\n').map((l) => l.trim()).filter(Boolean);
  const a = after.split('\n').map((l) => l.trim()).filter(Boolean);
  const out: string[] = [];
  // Simple LCS-based diff (small graphs; fine for ~60-200 lines).
  const rows = b.length + 1;
  const cols = a.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = b.length - 1; i >= 0; i--) {
    for (let j = a.length - 1; j >= 0; j--) {
      dp[i][j] = b[i] === a[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0, j = 0;
  while (i < b.length && j < a.length) {
    if (b[i] === a[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push(`- ${b[i]}`); i++; }
    else { out.push(`+ ${a[j]}`); j++; }
  }
  while (i < b.length) out.push(`- ${b[i++]}`);
  while (j < a.length) out.push(`+ ${a[j++]}`);
  return out.join('\n');
}
