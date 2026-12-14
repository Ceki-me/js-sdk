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
 * Regression test for the DOUBLE-webrtc.offer bug.
 *
 * _initP2P used to create a transport, send offer#1, then re-enter the retry
 * loop which re-offered offer#2 on the SAME RTCPeerConnection. Each
 * createOffer() spawned a second 'ceki-cmd' data channel on one pc, the host
 * rebuilt its controller peer per offer, and the late answer for offer#1 was
 * dropped as 'stale answer ignored' while the second handshake never
 * completed → 60% of workers fell to WS fallback.
 *
 * After the fix: exactly ONE webrtc.offer per retry attempt, and createOffer()
 * never duplicates the ceki-cmd channel on one pc.
 *
 * NOTE: real @roamhq/wrtc is used (createOffer/setLocalDescription are native
 * async), so we cannot drive the retry loop with fake timers — the native
 * completion never fires under fake timers. Instead we let the first attempt
 * run on real timers, snapshot what was SENT, then tear down.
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

  it('sends a fresh offer on a NEW transport after the 15s DC timeout, not a duplicate on the same pc', async () => {
    const client = new Client('test-key', {
      relayUrl: 'wss://relay.test/ws/agent',
      apiUrl: 'https://api.test/api',
      chatUrl: 'https://api.test/chat',
      reconnect: false,
    });
    await client._connect();

    const p2pPromise = (client as unknown as { _initP2P: (s: string) => Promise<void> })
      ._initP2P('sess-reoffer');

    // First attempt sends offer#1.
    await sleep(1500);
    const ws = MockWebSocket.last();
    const firstAttemptOffers = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(firstAttemptOffers.length).toBe(1);

    // Capture the pc identity of the first attempt, then advance past the 15s
    // DC timeout so the loop tears the transport down and builds a fresh one.
    const firstPc = (client as unknown as { _p2pLast: Map<string, WebRTCTransport> })._p2pLast.get('sess-reoffer');
    const firstPcId = (firstPc as unknown as { _pc: { connectionState: string } | null })?._pc;

    await sleep(16000); // 15s DC timeout + 0.5s rebuild pause

    const offersAfter = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    // attempt#1 (1) + attempt#2 (1) = 2 offers TOTAL.
    expect(offersAfter.length).toBe(2);

    // The second offer must be on a NEW transport (fresh pc), NOT a duplicate
    // createOffer on the first pc (old bug: 2 offers on one pc within the
    // first attempt).
    const secondPc = (client as unknown as { _p2pLast: Map<string, WebRTCTransport> })._p2pLast.get('sess-reoffer');
    const secondPcId = (secondPc as unknown as { _pc: { connectionState: string } | null })?._pc;
    expect(secondPcId).not.toBe(firstPcId);

    await client.close();
    p2pPromise.catch(() => {});
  }, 30000);
});
