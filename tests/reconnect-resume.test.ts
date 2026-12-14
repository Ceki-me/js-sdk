/**
 * A reconnect must restore the ADDRESS, not just the socket.
 *
 * After a drop the SDK reconnected and stopped there. On the relay a fresh
 * socket is a NEW connection — the old one was reaped from the renter registry
 * on close — so the session stayed ACTIVE with nobody able to receive its
 * cdp_response: commands kept going out, answers went nowhere, every call timed
 * out although the provider was healthy.
 *
 * Also covered: the P2P transport dies with the socket, and `_p2pFallback` is
 * permanent by design — a reconnect is the only moment it can be re-armed.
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

import { Client } from '../src/client.js';

beforeEach(() => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
  delete process.env.CEKI_FORCE_WS;
});

/** Register a Browser for a session on the client without going through rent(). */
function attachBrowser(client: Client, sessionId: string): any {
  const browser = { sessionId, _p2pFallback: false, close: vi.fn() };
  (client as any)._activeBrowsers.set(sessionId, browser);
  return browser;
}

describe('reconnect', () => {
  it('resumes every held session on the new socket', async () => {
    const pending = Client.create('test-key', { reconnect: true });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    attachBrowser(client, 'sess-A');
    attachBrowser(client, 'sess-B');

    const first = MockWebSocket.last();
    first.readyState = 3;
    first.emit('close', 1006, Buffer.from('gone'));

    // Backoff schedule starts at 1s.
    await vi.advanceTimersByTimeAsync(1500);

    const resumed = MockWebSocket.last().sent.filter((m) => m.type === 'resume');
    expect(resumed.map((m) => m.session_id)).toEqual(['sess-A', 'sess-B']);

    await client.disconnect();
  });

  it('re-arms the P2P fallback and rebuilds the transport', async () => {
    const pending = Client.create('test-key', { reconnect: true });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    const browser = attachBrowser(client, 'sess-A');
    browser._p2pFallback = true; // this session fell back to WS before the drop
    // A live transport that must be torn down with the socket.
    const fakeP2p = { cmdDcOpen: false, isConnected: false, close: vi.fn().mockResolvedValue(undefined) };
    (client as any)._p2pSessions.set('sess-A', fakeP2p);

    const first = MockWebSocket.last();
    first.readyState = 3;
    first.emit('close', 1006, Buffer.from('gone'));

    await vi.advanceTimersByTimeAsync(1500);

    expect(fakeP2p.close).toHaveBeenCalled();
    // The old transport must not survive the reconnect; the new one is built
    // per session by _initP2P and stays unregistered until its DC opens.
    expect((client as any)._p2pSessions.get('sess-A')).not.toBe(fakeP2p);

    await client.disconnect();
  });

  it('does not resume when reconnect is disabled', async () => {
    const pending = Client.create('test-key', { reconnect: false });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    attachBrowser(client, 'sess-A');
    const first = MockWebSocket.last();
    first.readyState = 3;
    first.emit('close', 1006, Buffer.from('gone'));

    await vi.advanceTimersByTimeAsync(2000);

    // No second socket, no resume message.
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
