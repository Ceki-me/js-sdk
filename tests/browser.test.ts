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
import { SessionEnded } from '../src/errors.js';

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

  const match = makeMatch();
  browser = new Browser(client, match, null);
  client._activeBrowsers.set(browser.sessionId, browser);
});

afterEach(() => {
  // Clean up without calling client.close() which needs timers
  client._activeBrowsers.clear();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
});

/** Auto-respond to CDP requests with given result */
function autoRespondCdp(result: unknown = {}) {
  const origSend = ws.send.bind(ws);
  vi.spyOn(ws, 'send').mockImplementation((data: string) => {
    origSend(data);
    const msg = JSON.parse(data);
    if (msg.type === 'cdp') {
      // Use queueMicrotask to resolve before timers but after current tick
      queueMicrotask(() => {
        ws.receive({ type: 'cdp_response', session_id: browser.sessionId, id: msg.id, result });
      });
    }
  });
}

describe('navigate()', () => {
  it('sends CDP Page.navigate via WS and receives response', async () => {
    autoRespondCdp({ url: 'https://example.com', frameId: 'F1' });

    // content: false — this test pins the raw navigation round trip. The
    // post-navigation page graph is covered in navigate-graph.test.ts, and it
    // polls real timers, which the fake clock here would stall.
    const result = await browser.navigate('https://example.com', 30000, { content: false });

    expect(result.url).toBe('https://example.com');
    expect(result.frameId).toBe('F1');

    const cdpMsg = ws.sent.find(m => m.type === 'cdp' && m.method === 'Page.navigate');
    expect(cdpMsg).toBeDefined();
    expect((cdpMsg!.params as Record<string, unknown>).url).toBe('https://example.com');
  });
});

describe('click()', () => {
  it('sends mousePressed + mouseReleased, stores lastPointer', async () => {
    autoRespondCdp({});

    await browser.click(100, 200);

    const pressed = ws.sent.find(
      m => m.type === 'cdp' && m.method === 'Input.dispatchMouseEvent' &&
        (m.params as Record<string, unknown>).type === 'mousePressed',
    );
    const released = ws.sent.find(
      m => m.type === 'cdp' && m.method === 'Input.dispatchMouseEvent' &&
        (m.params as Record<string, unknown>).type === 'mouseReleased',
    );
    expect(pressed).toBeDefined();
    expect(released).toBeDefined();
    expect((pressed!.params as Record<string, unknown>).x).toBe(100);
    expect((released!.params as Record<string, unknown>).y).toBe(200);
    expect(browser._lastPointer).toEqual([100, 200]);
  });
});

describe('type()', () => {
  it('without humanizer sends ONE Ceki.typeText carrying the full text', async () => {
    autoRespondCdp({});

    await browser.type('hello');

    const typeTextMsgs = ws.sent.filter(
      m => m.type === 'cdp' && m.method === 'Ceki.typeText',
    );
    expect(typeTextMsgs).toHaveLength(1);
    const params = typeTextMsgs[0].params as Record<string, unknown>;
    expect(params.text).toBe('hello');
    expect(params.human).toBeNull();
    // No per-char dispatchKeyEvent leaks — humanizer lives in the extension now (task 413).
    expect(ws.sent.filter(m => m.type === 'cdp' && m.method === 'Input.dispatchKeyEvent')).toHaveLength(0);
  });

  it('with humanizer sends ONE Ceki.typeText with the profile name', async () => {
    const { Humanizer } = await import('../src/humanize/humanizer.js');
    const { HumanProfile } = await import('../src/humanize/profile.js');
    const humanProfile = HumanProfile.fromDict({
      rng_seed: 42,
      name: 'natural',
      pre_action_ms: { type: [0, 0] },
      post_action_ms: { type: [0, 0] },
      typing: { wpm: 99999, jitter: 0, thinking_pause_prob: 0 },
    });
    browser._humanizer = new Humanizer(humanProfile);

    autoRespondCdp({});

    await browser.type('ab');

    const typeTextMsgs = ws.sent.filter(
      m => m.type === 'cdp' && m.method === 'Ceki.typeText',
    );
    expect(typeTextMsgs).toHaveLength(1);
    const params = typeTextMsgs[0].params as Record<string, unknown>;
    expect(params.text).toBe('ab');
    expect(params.human).toBe('natural');
  });

  it('mixed-case and non-ASCII still go in one Ceki.typeText — keymap lives in extension', async () => {
    autoRespondCdp({});

    await browser.type('Hi ы');

    const typeTextMsgs = ws.sent.filter(
      m => m.type === 'cdp' && m.method === 'Ceki.typeText',
    );
    expect(typeTextMsgs).toHaveLength(1);
    expect((typeTextMsgs[0].params as Record<string, unknown>).text).toBe('Hi ы');
    // SDK no longer splits per char — extension handles Shift / non-ASCII fallback.
    expect(ws.sent.filter(m => m.type === 'cdp' && m.method === 'Input.dispatchKeyEvent')).toHaveLength(0);
    expect(ws.sent.filter(m => m.type === 'cdp' && m.method === 'Input.insertText')).toHaveLength(0);
  });
});

describe('scroll()', () => {
  it('sends mouseWheel CDP command', async () => {
    autoRespondCdp({});

    await browser.scroll({ x: 50, y: 60, deltaY: -300 });

    const wheelMsg = ws.sent.find(
      m => m.type === 'cdp' && m.method === 'Input.dispatchMouseEvent' &&
        (m.params as Record<string, unknown>).type === 'mouseWheel',
    );
    expect(wheelMsg).toBeDefined();
    expect((wheelMsg!.params as Record<string, unknown>).x).toBe(50);
    expect((wheelMsg!.params as Record<string, unknown>).deltaY).toBe(-300);
  });
});

describe('screenshot()', () => {
  it('format base64 returns { data: string }', async () => {
    const fakeB64 = Buffer.from('fake-png').toString('base64');
    autoRespondCdp({ data: fakeB64 });

    const result = await browser.screenshot({ format: 'base64' });

    expect(result).toHaveProperty('data');
    expect((result as { data: string }).data).toBe(fakeB64);
  });

  it('format png returns Buffer', async () => {
    const fakeB64 = Buffer.from('fake-png').toString('base64');
    autoRespondCdp({ data: fakeB64 });

    const result = await browser.screenshot({ format: 'png' });

    expect(Buffer.isBuffer(result)).toBe(true);
  });

  it('handles P2P nested response format (bugfix regression)', async () => {
    // P2P DC path (extension p2p-manager.ts) wraps the SW response
    // as result.result instead of flat result. The WS path extracts
    // result.result correctly. This test verifies the SDK's screenshot()
    // handles both formats for backward compat with deployed extensions.
    const fakeB64 = Buffer.from('fake-png-data').toString('base64');
    // Simulate the nested response from a buggy P2P extension:
    //   { result: { result: { data: "base64..." } } }
    autoRespondCdp({ result: { data: fakeB64 } });

    const result = await browser.screenshot({ format: 'base64' });

    expect((result as { data: string }).data).toBe(fakeB64);
  });
});

describe('snapshot()', () => {
  it('returns screenshot + chat history + timestamp', async () => {
    const fakeB64 = Buffer.from('fake-png').toString('base64');
    autoRespondCdp({ data: fakeB64 });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        messages: [
          { id: 'msg-1', topic_id: 'topic-1', text: 'hello', type: 'text', created_at: '2024-01-01T00:00:00Z' },
        ],
      }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const snap = await browser.snapshot();

    expect(snap.screenshot).toBe(fakeB64);
    expect(snap.chat).toHaveLength(1);
    expect(snap.chat[0].text).toBe('hello');
    expect(snap.ts).toBeInstanceOf(Date);

    vi.unstubAllGlobals();
  });
});

describe('switchTab()', () => {
  it('sends { type: "switch_tab" }', async () => {
    await browser.switchTab();
    const msg = ws.sent.find(m => m.type === 'switch_tab');
    expect(msg).toBeDefined();
    expect(msg!.session_id).toBe(browser.sessionId);
  });
});

describe('configure()', () => {
  it('sends { type: "session.configure" }', async () => {
    await browser.configure({ maskingMode: true });
    const msg = ws.sent.find(m => m.type === 'session.configure');
    expect(msg).toBeDefined();
    expect(msg!.masking_mode).toBe(true);
  });

  it('passes proxy through to session.configure', async () => {
    await browser.configure({
      proxy: { scheme: 'http', host: '10.0.0.1', port: 3128, username: 'u', password: 'p' },
    });
    const msg = ws.sent.find(m => m.type === 'session.configure');
    expect(msg!.proxy).toEqual({
      scheme: 'http',
      host: '10.0.0.1',
      port: 3128,
      username: 'u',
      password: 'p',
    });
  });

  it('sends proxy: null as an explicit clear', async () => {
    // null must survive: a truthiness check would drop it and leave the
    // previous proxy in place, so "clear" would silently do nothing.
    await browser.configure({ proxy: null });
    const msg = ws.sent.find(m => m.type === 'session.configure');
    expect(msg).toBeDefined();
    expect('proxy' in msg!).toBe(true);
    expect(msg!.proxy).toBeNull();
  });

  it('omits the proxy key entirely when not supplied', async () => {
    await browser.configure({ maskingMode: true });
    const msg = ws.sent.find(m => m.type === 'session.configure');
    expect('proxy' in msg!).toBe(false);
  });
});

describe('close()', () => {
  it('sends session.end and resolves waitUntilEnded', async () => {
    const endedP = browser.waitUntilEnded();

    // Spy to auto-respond with session.ended
    const origSend = ws.send.bind(ws);
    vi.spyOn(ws, 'send').mockImplementation((data: string) => {
      origSend(data);
      const msg = JSON.parse(data);
      if (msg.type === 'session.end') {
        queueMicrotask(() => {
          ws.receive({ type: 'session.ended', session_id: browser.sessionId, reason: 'user_stop' });
        });
      }
    });

    await browser.close();
    const reason = await endedP;
    expect(reason).toBe('user_stop');

    const endMsg = ws.sent.find(m => m.type === 'session.end');
    expect(endMsg).toBeDefined();
  });
});

describe('release()', () => {
  it('is an alias for close()', async () => {
    const origSend = ws.send.bind(ws);
    vi.spyOn(ws, 'send').mockImplementation((data: string) => {
      origSend(data);
      const msg = JSON.parse(data);
      if (msg.type === 'session.end') {
        queueMicrotask(() => {
          ws.receive({ type: 'session.ended', session_id: browser.sessionId, reason: 'user_stop' });
        });
      }
    });

    await browser.release();
    expect(browser._endedReason).toBe('user_stop');
  });
});

describe('session ended events', () => {
  it('maps session.ended to SessionEnded', async () => {
    ws.receive({ type: 'session.ended', session_id: browser.sessionId, reason: 'provider_declined' });

    expect(browser._endedReason).toBe('provider_declined');

    await expect(browser.send({ method: 'Page.navigate', params: {} })).rejects.toThrow(SessionEnded);
  });
});
