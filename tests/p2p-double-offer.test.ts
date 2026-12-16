import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MockWebSocket } from './helpers.js';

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
import type { WebRTCTransport } from '../src/webrtc.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  MockWebSocket.reset();
  process.env.CEKI_HUMAN_DISABLE = '1';
  delete process.env.CEKI_FORCE_WS; // P2P must be ENABLED for this test
});

afterEach(() => {
  delete process.env.CEKI_HUMAN_DISABLE;
});

/**
 * The cold-start retry must not duplicate the offer, nor tear down the peer
 * connection that is still waiting for its answer.
 *
 * History: a previous shape re-entered the retry loop and called createOffer()
 * a second time on the SAME pc — which spawned a second 'ceki-cmd' data
 * channel, and the host rebuilt its controller peer per offer. That was fixed
 * by rebuilding the transport each round; but a fresh pc per round meant the
 * provider's answer to round N could land on round N+1's pc and be dropped as
 * a stale answer — the offer side opened its channels while the renter stayed
 * in `new` (observed live: 41 frames sent, 0 received).
 *
 * Current shape: ONE transport per session, ONE createOffer, and a re-send of
 * the same SDP on every timeout until the budget runs out. So the assertions
 * below are: exactly one createOffer, the same SDP is re-sent, and the number
 * of data channels does not grow.
 *
 * NOTE: real @roamhq/wrtc is used (createOffer/setLocalDescription are native
 * async), so we drive this on real timers.
 */
describe('P2P offer handshake', () => {
  it('sends exactly one webrtc.offer per _initP2P attempt (no double offer)', async () => {
    const client = new Client('test-key', {
      relayUrl: 'wss://relay.test/ws/agent',
      apiUrl: 'https://api.test/api',
      chatUrl: 'https://api.test/chat',
      reconnect: false,
    });
    await client._connect();

    const ws = MockWebSocket.last();
    expect(ws).toBeTruthy();

    // Kick off _initP2P WITHOUT awaiting (it blocks up to 90s waiting for the
    // DC). We only care what it SENT in the first attempt window.
    const p2pPromise = (client as unknown as { _initP2P: (s: string) => Promise<void> })
      ._initP2P('sess-double-offer');

    // Give the first attempt's createOffer + wsSend time to complete (native
    // async, ~100-300ms on wrtc).
    await sleep(1500);

    const offers = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    // Old code: 2 offers (pre-loop + first loop iteration) in this window.
    // New code: exactly 1.
    expect(offers.length).toBe(1);
    expect(offers[0].session_id).toBe('sess-double-offer');
    // ice_servers must ride along so the host creates its pc with TURN
    expect((offers[0] as Record<string, unknown>).ice_servers).toBeTruthy();

    // Only ONE ceki-cmd data channel may ever be created on the current pc.
    const p2p = (client as unknown as { _p2pLast: Map<string, WebRTCTransport> })._p2pLast.get('sess-double-offer');
    const cmdDc = (p2p as unknown as { _cmdDc: { label: string } | null })?._cmdDc;
    expect(cmdDc?.label).toBe('ceki-cmd');

    // Tear down so the pending DC-timeout timer dies with the client.
    await client.close();
    p2pPromise.catch(() => {});
  });

  it('re-sends the SAME offer on the SAME pc after the 15s DC timeout (no second createOffer)', async () => {
    const client = new Client('test-key', {
      relayUrl: 'wss://relay.test/ws/agent',
      apiUrl: 'https://api.test/api',
      chatUrl: 'https://api.test/chat',
      reconnect: false,
    });
    await client._connect();

    const p2pPromise = (client as unknown as { _initP2P: (s: string) => Promise<void> })
      ._initP2P('sess-reoffer');

    // First send: offer#1.
    await sleep(1500);
    const ws = MockWebSocket.last();
    const firstOffers = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(firstOffers.length).toBe(1);

    const firstPc = (client as unknown as { _p2pLast: Map<string, WebRTCTransport> })._p2pLast.get('sess-reoffer');
    const firstPcId = (firstPc as unknown as { _pc: { connectionState: string } | null })?._pc;

    // Advance past one 15s DC timeout.
    await sleep(16000);

    const offersAfter = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(offersAfter.length).toBe(2);

    // Same pc, same SDP — a re-send, not a re-offer.
    const secondPc = (client as unknown as { _p2pLast: Map<string, WebRTCTransport> })._p2pLast.get('sess-reoffer');
    const secondPcId = (secondPc as unknown as { _pc: { connectionState: string } | null })?._pc;
    expect(secondPcId).toBe(firstPcId);
    expect(offersAfter[1].sdp).toBe(offersAfter[0].sdp);

    await client.close();
    p2pPromise.catch(() => {});
  }, 30000);
});
