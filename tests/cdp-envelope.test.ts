/**
 * Regression guards for the `Runtime.evaluate` envelope in act() and upload().
 *
 * Deployed providers differ in what they put on the wire: the plain CDP shape
 * (`{ result: { value } }`) and a P2P DataChannel variant that wraps the SW
 * reply one level deeper (`{ result: { result: { value } } }`). Reading only
 * the flat form makes the value `undefined`, which turned a failed click into
 * a reported success and a filled field into a silent no-op. navigate() was
 * fixed first; these pin the same guarantee for the rest of the surface.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

vi.mock('@vexralabs/zerodom', () => ({
  parseHtml: (html: string, url = 'about:blank') => ({
    toCompactText: () => `PAGE: t | ${url}\n[01] button 'Search'`,
    toJson: () => JSON.stringify({
      nodes: [{
        id: 'node_01', type: 'button', role: 'button', label: 'Search',
        selector: '#go', action: 'click', href: null,
      }],
      metadata: { url },
    }),
  }),
}));

import { Browser } from '../src/browser.js';
import { Client } from '../src/client.js';

const PAGE =
  '<html><body><button id="go">Search</button></html>';

let client: Client;
let browser: Browser;

beforeEach(async () => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';

  const p = Client.create('key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  client = await p;

  browser = new Browser(client, makeMatch(), null);
  client._activeBrowsers.set(browser.sessionId, browser);
});

afterEach(() => {
  client._activeBrowsers.clear();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
});

/** Stub send() by method + expression, in either envelope shape. */
function stubSend(
  reply: (expr: string) => unknown,
  opts: { nested?: boolean } = {},
): void {
  vi.spyOn(browser, 'send').mockImplementation((async (
    cdp: { method: string; params?: Record<string, unknown> },
  ) => {
    if (cdp.method === 'Runtime.evaluate') {
      const expr = String(cdp.params?.expression ?? '');
      const body = reply(expr) ?? {};
      return opts.nested ? { result: { result: body } } : { result: body };
    }
    return {};
  }) as never);
}

describe('act() reads the envelope', () => {
  it('throws when the page reports the element is gone (flat)', async () => {
    stubSend((expr) => {
      if (expr.includes('outerHTML')) return { value: PAGE };
      if (expr.includes('querySelector')) return { value: { ok: false, error: 'no element' } };
      return { value: null };
    });

    await expect(browser.act('click[1]')).rejects.toThrow(/no element/);
  });

  it('throws when the page reports the element is gone (nested)', async () => {
    // Before the fix this returned {ok: true}: `val` was undefined, so the
    // "action failed" branch was never reached and a dead click read as success.
    stubSend((expr) => {
      if (expr.includes('outerHTML')) return { value: PAGE };
      if (expr.includes('querySelector')) return { value: { ok: false, error: 'no element' } };
      return { value: null };
    }, { nested: true });

    await expect(browser.act('click[1]')).rejects.toThrow(/no element/);
  });

  it('succeeds on a real click through the nested envelope', async () => {
    stubSend((expr) => {
      if (expr.includes('outerHTML')) return { value: PAGE };
      if (expr.includes('querySelector')) return { value: { ok: true } };
      return { value: null };
    }, { nested: true });

    const res = await browser.act('click[1]');
    expect(res.ok).toBe(true);
    expect(res.nodes).toBe(1);
  });
});

describe('upload() reads the envelope', () => {
  it('reports the size the page reports (flat)', async () => {
    stubSend(() => ({ value: JSON.stringify({ ok: true, filename: 'a.txt', size: 999 }) }));

    const res = await browser.upload('#go', Buffer.from('abc'), 'a.txt');
    // 999 comes from the page's reply — the 3-byte buffer is what we sent.
    expect(res.size).toBe(999);
    expect(res.filename).toBe('a.txt');
  });

  it('reports the size the page reports (nested)', async () => {
    // Before the fix resultObj was undefined on this path, so the method fell
    // through to { ok: true, ... } — a page reporting ok: false looked fine.
    stubSend(() => ({ value: JSON.stringify({ ok: true, filename: 'a.txt', size: 999 }) }),
      { nested: true });

    const res = await browser.upload('#go', Buffer.from('abc'), 'a.txt');
    expect(res.size).toBe(999);
    expect(res.filename).toBe('a.txt');
  });

  it('surfaces a page-reported failure instead of a silent ok (nested)', async () => {
    stubSend(() => ({ value: JSON.stringify({ ok: false, filename: '', size: 0 }) }),
      { nested: true });

    const res = await browser.upload('#go', Buffer.from('abc'), 'a.txt');
    expect(res.ok).toBe(false);
  });
});
