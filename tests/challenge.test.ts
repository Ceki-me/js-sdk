import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { MockWebSocket, makeMatch } from './helpers.js';

vi.mock('ws', () => {
  return { default: MockWebSocket, WebSocket: MockWebSocket };
});

vi.mock('../src/state.js', () => ({
  saveSession: vi.fn(),
  loadSession: vi.fn(() => null),
  deleteSession: vi.fn(),
  getLastSeenTs: vi.fn(() => null),
  updateLastSeenTs: vi.fn(),
}));

import { Browser } from '../src/browser.js';
import { Client } from '../src/client.js';
import { CloudflareChallengeError } from '../src/errors.js';
import { looksLikeChallenge } from '../src/challenge.js';
import { DaemonServer } from '../src/daemon.js';

const PAGE_HTML =
  '<html><head><title>Example</title></head><body>' +
  '<a href="/">Home</a><input name="q"/><button>Search</button></body></html>';

// ── looksLikeChallenge: the 9 HTML cases ────────────────────────────────

describe('looksLikeChallenge', () => {
  it('detects a real Cloudflare interstitial', () => {
    const html = `<!DOCTYPE html><html><head><title>Just a moment...</title>
      <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
      </head><body><div id="cf-chl-widget-abc123"></div>
      <p>Humans only</p></body></html>`;

    expect(looksLikeChallenge(html)).toBe(true);
  });

  it('detects the Turnstile iframe variant', () => {
    const html = `<html><head><title>Attention Required!</title></head>
      <body><iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe></body></html>`;

    expect(looksLikeChallenge(html)).toBe(true);
  });

  it('detects the security-verification copy', () => {
    const html = `<html><head><title>Just a moment...</title>
      <script src="/cdn-cgi/challenge-platform/x"></script></head>
      <body>Performing security verification</body></html>`;

    expect(looksLikeChallenge(html)).toBe(true);
  });

  it('does not flag a normal page', () => {
    const html = `<html><head><title>Example Domain</title></head>
      <body><h1>Example Domain</h1><p>This domain is for use in examples.</p></body></html>`;

    expect(looksLikeChallenge(html)).toBe(false);
  });

  it('does not flag a page that merely mentions Cloudflare', () => {
    const html = `<html><head><title>How Cloudflare works</title></head>
      <body><p>Just a moment of your time — here is how challenges work.</p></body></html>`;

    expect(looksLikeChallenge(html)).toBe(false);
  });

  it('does not flag a page with the marker but no interstitial copy', () => {
    const html = `<html><head><title>Docs</title>
      <script src="/cdn-cgi/challenge-platform/loader.js"></script></head>
      <body><h1>Real documentation content</h1></body></html>`;

    expect(looksLikeChallenge(html)).toBe(false);
  });

  it('does not flag a page with the copy but no marker', () => {
    const html = `<html><head><title>Support</title></head>
      <body><p>If you see "Just a moment..." you are being verified.</p></body></html>`;

    expect(looksLikeChallenge(html)).toBe(false);
  });

  it('only inspects the head of the document', () => {
    const padding = 'x'.repeat(25_000);
    const html = `<html><head><title>Real</title></head><body>${padding}
      <div id="cf-chl-widget-abc"></div>Just a moment...</body></html>`;

    expect(looksLikeChallenge(html)).toBe(false);
  });

  it('handles an empty string', () => {
    expect(looksLikeChallenge('')).toBe(false);
  });
});

// ── Mocked CDP: navigate + solve ────────────────────────────────────────

let client: Client;
let ws: MockWebSocket;
let browser: Browser;

beforeEach(async () => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';

  const p = Client.create('key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  client = await p;
  ws = MockWebSocket.last();

  browser = new Browser(client, makeMatch(), null);
  client._activeBrowsers.set(browser.sessionId, browser);
});

afterEach(() => {
  client._activeBrowsers.clear();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
});

/** Reply to each CDP command with whatever `handler` returns for it. */
function respondWith(handler: (msg: Record<string, unknown>) => unknown): void {
  const origSend = ws.send.bind(ws);
  vi.spyOn(ws, 'send').mockImplementation((data: string) => {
    origSend(data);
    const msg = JSON.parse(data);
    if (msg.type !== 'cdp') return;
    const result = handler(msg);
    queueMicrotask(() => {
      ws.receive({ type: 'cdp_response', session_id: browser.sessionId, id: msg.id, result });
    });
  });
}

/** Advance the fake clock until the promise settles. */
async function drive<T>(promise: Promise<T>, totalMs = 20000): Promise<T> {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  const p = promise.then(
    (v) => { state.done = true; state.value = v; return v; },
    (e) => { state.done = true; state.error = e; throw e; },
  );
  p.catch(() => {});
  for (let t = 0; t < totalMs && !state.done; t += 50) {
    await vi.advanceTimersByTimeAsync(50);
  }
  if (state.error) throw state.error;
  return await p;
}

const CLASSIFY_MARKER = 'does not provide services in your region';

function isClassify(msg: Record<string, unknown>): boolean {
  const expr = String((msg.params as Record<string, unknown> | undefined)?.expression ?? '');
  return msg.method === 'Runtime.evaluate' && expr.includes(CLASSIFY_MARKER);
}

interface Scenario {
  /** Page classification answers, consumed in order (last one repeats). */
  classifications: string[];
  html?: string;
  /** When true, the classification never turns ok (clicks do nothing). */
  sticky?: boolean;
}

/**
 * Scripted CDP backend for the challenge flow: navigate → classify → clicks →
 * re-classify → outerHTML graph read.
 */
function challengeResponder(scn: Scenario): {
  clicks: () => number;
  extraEvals: () => number;
} {
  const states = [...scn.classifications];
  let classifyCalls = 0;
  let clicks = 0;
  const html = scn.html ?? PAGE_HTML;

  respondWith((msg) => {
    const method = msg.method;
    if (method === 'Page.navigate') return { url: 'https://example.com/', frameId: 'F1' };
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
    }
    if (method === 'Input.dispatchMouseEvent') {
      if ((msg.params as Record<string, unknown>).type === 'mousePressed') clicks++;
      return {};
    }
    if (method === 'Runtime.evaluate') {
      if (isClassify(msg)) {
        classifyCalls++;
        const value = scn.sticky
          ? states[states.length - 1]
          : states[Math.min(classifyCalls - 1, states.length - 1)];
        return { result: { value } };
      }
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
      if (expr.includes('location.href')) return { result: { value: 'https://example.com/' } };
      if (expr === 'document.documentElement.outerHTML') return { result: { value: html } };
    }
    return {};
  });

  return {
    clicks: () => clicks,
    extraEvals: () => classifyCalls,
  };
}

describe('navigate() cloudflare handling', () => {
  it('default (flag off): no classification and no clicks', async () => {
    const scn = challengeResponder({ classifications: ['ok'] });
    const result = await drive(browser.navigate('https://example.com/'));
    expect(result.ok).toBe(true);
    expect(scn.extraEvals()).toBe(0);
    expect(scn.clicks()).toBe(0);
    expect(ws.sent.some((m) => m.type === 'cdp' && m.method === 'Page.getLayoutMetrics')).toBe(false);
    expect(ws.sent.some((m) => m.type === 'cdp' && m.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('solveChallenge: challenge → clicks → ok returns graph + challengeSolved', async () => {
    // classify #1: challenge; solve loop classify #2: ok; post-solve #3: ok
    const scn = challengeResponder({ classifications: ['challenge', 'ok', 'ok'] });
    const result = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }),
    );

    expect(result.ok).toBe(true);
    expect(result.challengeSolved).toBe(true);
    expect(typeof result.compact).toBe('string');
    expect(result.compact).toContain('Search');
    expect(scn.clicks()).toBe(1);
    // Click lands on the centre grid (0.5 * viewport) for the first point.
    const clickMsg = ws.sent.find(
      (m) => m.type === 'cdp' && m.method === 'Input.dispatchMouseEvent' &&
        (m.params as Record<string, unknown>).type === 'mousePressed',
    );
    expect(clickMsg).toBeDefined();
    expect((clickMsg!.params as Record<string, unknown>).x).toBe(640);
    expect((clickMsg!.params as Record<string, unknown>).y).toBe(336); // 0.42 * 800
  });

  it('solveChallenge: retries across the click grid until the page is ok', async () => {
    // classify #1 challenge; solve loop #2 challenge (after click 1); #3 ok
    // (after click 2); post-solve #4 ok.
    const scn = challengeResponder({
      classifications: ['challenge', 'challenge', 'ok', 'ok'],
    });
    const result = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }),
    );
    expect(result.challengeSolved).toBe(true);
    expect(scn.clicks()).toBe(2);
  });

  it('solveChallenge: blocked ip throws CloudflareChallengeError without clicking', async () => {
    const scn = challengeResponder({ classifications: ['blocked-ip'] });
    const err = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect((err as CloudflareChallengeError).kind).toBe('ip');
    expect(scn.clicks()).toBe(0);
  });

  it('solveChallenge: blocked geo throws CloudflareChallengeError(geo)', async () => {
    challengeResponder({ classifications: ['blocked-geo'] });
    const err = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect((err as CloudflareChallengeError).kind).toBe('geo');
  });

  it('solveChallenge: blocked verification throws CloudflareChallengeError(verification)', async () => {
    challengeResponder({ classifications: ['blocked-verification'] });
    const err = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect((err as CloudflareChallengeError).kind).toBe('verification');
  });

  it('solveChallenge: unreadable page (unknown) throws, never returns ok', async () => {
    // A non-string evaluate answer reads as null in classifyPage → unknown.
    respondWith((msg) => {
      if (msg.method === 'Page.navigate') return { url: 'https://example.com/', frameId: 'F1' };
      if (msg.method === 'Runtime.evaluate') {
        const expr = String((msg.params as Record<string, unknown>).expression ?? '');
        if (expr.includes(CLASSIFY_MARKER)) return { result: { value: null } };
        if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
        if (expr.includes('location.href')) return { result: { value: 'https://example.com/' } };
        return { result: { value: PAGE_HTML } };
      }
      return {};
    });

    const err = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect((err as CloudflareChallengeError).kind).toBe('unknown');
  });

  it('solveChallenge: small timeout bounds the click-through', async () => {
    // With a 6 s budget only one click fits: the next iteration would start a
    // click it cannot finish waiting for (3.5 s) plus the 4 s guard.
    const scn = challengeResponder({ classifications: ['challenge'], sticky: true });
    const err = await drive(
      browser.navigate('https://example.com/', 6000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
      30000,
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect(scn.clicks()).toBe(1);
  });

  it('solveChallenge: challenge never clears → throws and does not return the interstitial', async () => {
    const scn = challengeResponder({
      classifications: ['challenge'],
      sticky: true,
    });
    const err = await drive(
      browser.navigate('https://example.com/', 30000, { solveChallenge: true }).then(
        () => null,
        (e) => e,
      ),
      60000,
    );
    expect(err).toBeInstanceOf(CloudflareChallengeError);
    expect(scn.clicks()).toBeGreaterThan(0);
    expect(scn.clicks()).toBeLessThanOrEqual(8);
  });
});

describe('browser.solveChallenge() standalone', () => {
  it('returns solved: true when the page is already ok', async () => {
    challengeResponder({ classifications: ['ok'] });
    const result = await drive(browser.solveChallenge());
    expect(result).toEqual({ solved: true });
  });

  it('returns kind for blocked pages without clicking', async () => {
    const scn = challengeResponder({ classifications: ['blocked-ip'] });
    const result = await drive(browser.solveChallenge());
    expect(result).toEqual({ solved: false, kind: 'ip' });
    expect(scn.clicks()).toBe(0);
  });

  it('clicks through a challenge and reports solved', async () => {
    const scn = challengeResponder({ classifications: ['challenge', 'ok'] });
    const result = await drive(browser.solveChallenge());
    expect(result).toEqual({ solved: true });
    expect(scn.clicks()).toBe(1);
  });

  it('respects the timeout budget', async () => {
    // With a 6000 ms budget only one click fits: the next iteration would
    // start a click it cannot finish waiting for (3500 ms) plus 4000 ms guard.
    const scn = challengeResponder({ classifications: ['challenge'], sticky: true });
    const result = await drive(browser.solveChallenge({ timeout: 6000 }));
    expect(result.solved).toBe(false);
    expect(scn.clicks()).toBe(1);
  });
});


describe('CLI wiring', () => {
  it('navigate --solve-challenge is advertised in help', () => {
    const cli = path.resolve(__dirname, '../dist/cli.js');
    const out = execFileSync(process.execPath, [cli, '--help'], { timeout: 5000 }).toString();
    expect(out).toContain('--solve-challenge');
  });
});

describe('daemon wiring', () => {
  it('_handleNavigate forwards solve_challenge to browser.navigate', async () => {
    const server = new DaemonServer('127.0.0.1', 18993);
    const navigate = vi.fn(async () => ({ ok: true }));
    const browser = { sessionId: 'sess-ch', navigate };
    (server as any)._sessions.set('sess-ch', { client: {}, browser });

    await (server as any)._handleNavigate({
      session_id: 'sess-ch', url: 'https://example.com/', solve_challenge: true,
    });
    expect(navigate).toHaveBeenCalledWith('https://example.com/', 30000, {
      human: undefined, content: true, viewportOnly: false, solveChallenge: true,
    });
  });

  it('_handleNavigate leaves solveChallenge off when the parameter is absent', async () => {
    const server = new DaemonServer('127.0.0.1', 18992);
    const navigate = vi.fn(async () => ({ ok: true }));
    const browser = { sessionId: 'sess-ch', navigate };
    (server as any)._sessions.set('sess-ch', { client: {}, browser });

    await (server as any)._handleNavigate({
      session_id: 'sess-ch', url: 'https://example.com/',
    });
    expect(navigate).toHaveBeenCalledWith('https://example.com/', 30000, {
      human: undefined, content: true, viewportOnly: false, solveChallenge: false,
    });
  });
});
