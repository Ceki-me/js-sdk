/**
 * When every route to the browser is gone, the rental must stop — not linger.
 *
 * Signaling is the only path to a session: with the socket unrecoverable there
 * is no P2P handshake and no WS command channel, so the browser cannot be
 * commanded at all. A rental bills per minute, and the previous behaviour just
 * rejected pending calls and left the session running until a human noticed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockWebSocket, makeMatch } from './helpers.js';

vi.mock('ws', () => ({ default: MockWebSocket, WebSocket: MockWebSocket }));
vi.mock('../src/state.js', () => ({
  saveSession: vi.fn(),
  loadSession: vi.fn(() => null),
  deleteSession: vi.fn(),
  getLastSeenTs: vi.fn(() => null),
  updateLastSeenTs: vi.fn(),
}));

import { Client } from '../src/client.js';
import { Browser } from '../src/browser.js';

beforeEach(() => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';
  process.env.CEKI_FORCE_WS = '1';
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
  delete process.env.CEKI_FORCE_WS;
});

describe('reconnect exhausted', () => {
  it('ends the rentals instead of leaving them billing', async () => {
    const pending = Client.create('test-key', { reconnect: true });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    const browser = new Browser(client, makeMatch({ session_id: 'sess-dead' }), null);
    client._activeBrowsers.set('sess-dead', browser);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);

    // Burn the whole reconnect budget: each close schedules another attempt.
    // Eat the whole reconnect budget: the close handler schedules another
    // attempt, and when the counter is spent the client gives up.
    (client as any)._reconnectAttempt = 10; // MAX_RECONNECT_ATTEMPTS
    const ws = MockWebSocket.last();
    ws.readyState = 3;
    ws.emit('close', 1006, Buffer.from('gone'));
    await vi.advanceTimersByTimeAsync(1000);

    // The client gave up on the session and told the backend to stop billing.
    expect(client._activeBrowsers.has('sess-dead')).toBe(false);
    expect(browser._endedReason).toBe('reconnect_exhausted');
    const [url, opts] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toContain('/api/sessions/sess-dead/end');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body).reason).toBe('reconnect_exhausted');

    vi.unstubAllGlobals();
  });

  it('a command on the abandoned session throws instead of hanging', async () => {
    const pending = Client.create('test-key', { reconnect: true });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    const browser = new Browser(client, makeMatch({ session_id: 'sess-dead-2' }), null);
    client._activeBrowsers.set('sess-dead-2', browser);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));

    // Eat the whole reconnect budget: the close handler schedules another
    // attempt, and when the counter is spent the client gives up.
    (client as any)._reconnectAttempt = 10; // MAX_RECONNECT_ATTEMPTS
    const ws = MockWebSocket.last();
    ws.readyState = 3;
    ws.emit('close', 1006, Buffer.from('gone'));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(browser.send({ method: 'Page.navigate', params: { url: 'https://x.test' } }, 100))
      .rejects.toThrow(/reconnect_exhausted/);

    vi.unstubAllGlobals();
  });
});
