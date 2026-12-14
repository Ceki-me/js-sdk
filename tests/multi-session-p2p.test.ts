/**
 * One client, several rentals at once (three browsers, or two slots of one
 * browser plus another) — and each session needs its OWN P2P transport.
 *
 * The bug this guards: the client kept a single `_p2p` for the whole client and
 * `_initP2P` returned early when that one was live ("a live transport already
 * exists — don't touch it"). The first rent got P2P; every later session was
 * silently stuck on the WS path, which is both slower and the path that broke
 * whenever a second socket appeared. `Browser.send()` also read the shared
 * field, so a session could send over a sibling's data channel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockWebSocket } from './helpers.js';

vi.mock('ws', () => ({ default: MockWebSocket, WebSocket: MockWebSocket }));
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

function fakeTransport(open = false): any {
  return {
    cmdDcOpen: open,
    isConnected: open,
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('per-session P2P transports', () => {
  it('keeps one transport per session instead of one per client', async () => {
    const pending = Client.create('test-key', { reconnect: false });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    const a = fakeTransport(true);
    const b = fakeTransport(true);
    client._p2pSessions.set('sess-A', a);
    client._p2pSessions.set('sess-B', b);

    expect(client.p2pSessionCount).toBe(2);
    expect(client.p2pFor('sess-A')).toBe(a);
    expect(client.p2pFor('sess-B')).toBe(b);
    // A session that never started P2P must not borrow a sibling's channel.
    expect(client.p2pFor('sess-C')).toBeNull();

    await client.disconnect();
  });

  it('does not skip initialization because another session is live', async () => {
    const pending = Client.create('test-key', { reconnect: false });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    client._p2pSessions.set('sess-A', fakeTransport(true));

    // The old guard returned here for ANY session once one was live; now the
    // second session must get its own attempt (an offer goes out for it).
    const ws = MockWebSocket.last();
    (client as any)._initP2P('sess-B');

    await vi.advanceTimersByTimeAsync(300);
    const offers = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(offers.some((o) => o.session_id === 'sess-B')).toBe(true);

    await client.disconnect();
  });

  it('routes signaling to the session that owns the handshake', async () => {
    const pending = Client.create('test-key', { reconnect: false });
    await vi.advanceTimersByTimeAsync(1);
    const client = await pending;

    const a: any = { ...fakeTransport(true), setRemoteDescription: vi.fn().mockResolvedValue(undefined), addIceCandidate: vi.fn().mockResolvedValue(undefined) };
    const b: any = { ...fakeTransport(true), setRemoteDescription: vi.fn().mockResolvedValue(undefined), addIceCandidate: vi.fn().mockResolvedValue(undefined) };
    client._p2pSessions.set('sess-A', a);
    client._p2pSessions.set('sess-B', b);

    const ws = MockWebSocket.last();
    ws.receive({ type: 'webrtc.answer', session_id: 'sess-B', sdp: 'v=0 answer' });
    ws.receive({
      type: 'webrtc.ice_candidate',
      session_id: 'sess-A',
      candidate: 'candidate:1 1 udp 1 1.2.3.4 1 typ host',
      sdp_mid: '0',
      sdp_mline_index: 0,
    });
    await vi.advanceTimersByTimeAsync(50);

    expect(b.setRemoteDescription).toHaveBeenCalledOnce();
    expect(a.setRemoteDescription).not.toHaveBeenCalled();
    expect(a.addIceCandidate).toHaveBeenCalledOnce();
    expect(b.addIceCandidate).not.toHaveBeenCalled();

    await client.disconnect();
  });
});
