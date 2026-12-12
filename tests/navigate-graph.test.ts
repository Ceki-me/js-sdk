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

import { Browser } from '../src/browser.js';
import { Client } from '../src/client.js';

const PAGE_HTML =
  '<html><head><title>Example</title></head><body>' +
  '<a href="/">Home</a><input name="q"/><button>Search</button></body></html>';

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

/**
 * Reply to CDP commands by method. Runtime.evaluate answers depend on the
 * expression, so the navigate → wait-for-load → outerHTML sequence can be
 * driven end to end without a real browser.
 */
function respondByMethod(): void {
  const origSend = ws.send.bind(ws);
  vi.spyOn(ws, 'send').mockImplementation((data: string) => {
    origSend(data);
    const msg = JSON.parse(data);
    if (msg.type !== 'cdp') return;
    let result: unknown = {};
    if (msg.method === 'Page.navigate') {
      result = { url: 'https://example.com/', frameId: 'F1' };
    } else if (msg.method === 'Runtime.evaluate') {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (expr.includes('readyState')) result = { result: { value: { rs: 'complete' } } };
      else if (expr.includes('location.href')) result = { result: { value: 'https://example.com/' } };
      else if (expr.includes('outerHTML')) result = { result: { value: PAGE_HTML } };
    }
    queueMicrotask(() => {
      ws.receive({ type: 'cdp_response', session_id: browser.sessionId, id: msg.id, result });
    });
  });
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  // _waitForLoad polls on a 150 ms timer; let the fake clock advance.
  const p = promise.then((v) => v);
  await vi.advanceTimersByTimeAsync(1000);
  return p;
}

describe('navigate() page body', () => {
  it('returns the zerodom graph instead of raw HTML', async () => {
    respondByMethod();
    const result = await settle(browser.navigate('https://example.com/'));

    expect(result.ok).toBe(true);
    expect(result.frameId).toBe('F1');
    expect(result.url).toBe('https://example.com/');
    // Graph, not the raw document: no <html>/<head> boilerplate anywhere.
    expect(typeof result.compact).toBe('string');
    expect(result.compact).toContain('Search');
    expect(result.compact).not.toContain('<html');
    expect(Array.isArray(result.nodes)).toBe(true);
    expect((result.nodes as unknown[]).length).toBeGreaterThanOrEqual(3);
  });

  it('waits for the new document before reading it', async () => {
    respondByMethod();
    await settle(browser.navigate('https://example.com/'));

    const methods = ws.sent.filter((m) => m.type === 'cdp').map((m) => m.method);
    const navIdx = methods.indexOf('Page.navigate');
    expect(navIdx).toBeGreaterThanOrEqual(0);
    // A readyState poll must land between navigate and the HTML read.
    const readyIdx = ws.sent.findIndex(
      (m) => m.type === 'cdp' && m.method === 'Runtime.evaluate' &&
        String((m.params as Record<string, unknown>).expression).includes('readyState'),
    );
    const htmlIdx = ws.sent.findIndex(
      (m) => m.type === 'cdp' && m.method === 'Runtime.evaluate' &&
        String((m.params as Record<string, unknown>).expression).includes('outerHTML'),
    );
    expect(readyIdx).toBeGreaterThan(navIdx);
    expect(htmlIdx).toBeGreaterThan(readyIdx);
  });

  it('content: false skips the parse entirely', async () => {
    respondByMethod();
    const result = await settle(browser.navigate('https://example.com/', 30000, { content: false }));

    expect(result).toEqual({ ok: true, url: 'https://example.com/', frameId: 'F1' });
    const htmlRead = ws.sent.some(
      (m) => m.type === 'cdp' && m.method === 'Runtime.evaluate' &&
        String((m.params as Record<string, unknown>).expression).includes('outerHTML'),
    );
    expect(htmlRead).toBe(false);
  });

  it('navigates successfully even when the graph cannot be built', async () => {
    // Page blanks its body → outerHTML read yields nothing. The navigation
    // itself succeeded, so the caller must get ok + a warning, never a throw.
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === 'Page.navigate') return { url: 'https://example.com/', frameId: 'F1' };
      if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
      if (expr.includes('location.href')) return { result: { value: 'https://example.com/' } };
      return { result: { value: '' } };
    });

    const result = await settle(browser.navigate('https://example.com/'));
    expect(result.ok).toBe(true);
    expect(result.frameId).toBe('F1');
    expect(typeof result.warning).toBe('string');
    expect(result.nodes).toBeUndefined();
  });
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

describe('navigate() reports the real outcome', () => {
  it('ok: false + errorText when the navigation fails', async () => {
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === 'Page.navigate') {
        return { errorText: 'net::ERR_NAME_NOT_RESOLVED', frameId: 'F1' };
      }
      if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
      // A failed navigation leaves the tab on the browser's error page.
      return { result: { value: 'chrome-error://chromewebdata/' } };
    });

    const result = await settle(browser.navigate('https://no-such-host.invalid/'));

    expect(result.ok).toBe(false);
    expect(result.errorText).toBe('net::ERR_NAME_NOT_RESOLVED');
    // The tab's real location — not the URL that was requested.
    expect(result.url).toBe('chrome-error://chromewebdata/');
    // Nothing to parse on an error page.
    expect(result.nodes).toBeUndefined();
  });

  it('ok: false when Chrome reports no errorText but lands on an error page', async () => {
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === 'Page.navigate') return { frameId: 'F1' };
      if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
      return { result: { value: 'chrome-error://chromewebdata/' } };
    });

    const result = await settle(browser.navigate('https://no-such-host.invalid/'));
    expect(result.ok).toBe(false);
  });

  it('url is the post-redirect location, not the requested one', async () => {
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === 'Page.navigate') {
        return { url: 'http://wikipedia.org/', frameId: 'F1' };
      }
      if (expr.includes('readyState')) return { result: { value: { rs: 'complete' } } };
      if (expr.includes('location.href')) return { result: { value: 'https://www.wikipedia.org/' } };
      return { result: { value: PAGE_HTML } };
    });

    const result = await settle(browser.navigate('http://wikipedia.org/'));

    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://www.wikipedia.org/');
    // The graph must describe the same document the URL points at.
    expect(result.compact).toContain('PAGE: Example | https://www.wikipedia.org/');
  });
});

describe('navigate() tolerates the nested P2P envelope', () => {
  it('reads values from { result: { result: { value } } }', async () => {
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === "Page.navigate") return { result: { url: "https://example.com/", frameId: "F1" } };
      if (expr.includes('readyState')) return { result: { result: { value: { rs: 'complete' } } } };
      if (expr.includes('location.href')) return { result: { result: { value: 'https://example.com/' } } };
      return { result: { result: { value: PAGE_HTML } } };
    });

    const result = await settle(browser.navigate('https://example.com/'));

    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://example.com/');
    expect(typeof result.compact).toBe('string');
    expect(result.compact).toContain('Search');
  });

  it('loses neither errorText nor ok on the nested envelope', async () => {
    respondWith((msg) => {
      const expr = String((msg.params as Record<string, unknown>).expression ?? '');
      if (msg.method === 'Page.navigate') {
        return { result: { errorText: 'net::ERR_NAME_NOT_RESOLVED', frameId: 'F1' } };
      }
      if (expr.includes('readyState')) return { result: { result: { value: { rs: 'complete' } } } };
      return { result: { result: { value: 'chrome-error://chromewebdata/' } } };
    });

    const result = await settle(browser.navigate('https://no-such-host.invalid/'));

    expect(result.ok).toBe(false);
    expect(result.errorText).toBe('net::ERR_NAME_NOT_RESOLVED');
    expect(result.url).toBe('chrome-error://chromewebdata/');
  });
});
