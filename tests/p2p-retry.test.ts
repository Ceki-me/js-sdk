/**
 * "Fallback" must stay a fallback, not a verdict.
 *
 * A data channel can die mid-rent. Two things used to make that permanent:
 * `_p2pFallback` was never cleared outside a reconnect, and a failed DC only
 * dropped the transport without another attempt. A session then ran degraded on
 * the slow WS path for the rest of the rental — while the path itself is the
 * one that breaks whenever a second socket appears. Retrying has to be bounded
 * though: a provider that simply cannot do P2P must not be hammered for hours.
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
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
  delete process.env.CEKI_FORCE_WS;
});

async function makeClient(): Promise<Client> {
  const pending = Client.create('test-key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  return await pending;
}

describe('P2P retry', () => {
  it('re-arms a session that fell back to WS', async () => {
    const client = await makeClient();
    const browser = new Browser(client, makeMatch({ session_id: 'sess-retry' }), null);
    client._activeBrowsers.set('sess-retry', browser);
    browser._p2pFallback = true;

    const ws = MockWebSocket.last();
    client._retryP2p('sess-retry', 'dc-failed');
    await vi.advanceTimersByTimeAsync(300);

    // The fallback flag is cleared and a new offer went out for the session.
    expect(browser._p2pFallback).toBe(false);
    const offers = ws.sent.filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(offers.some((o) => o.session_id === 'sess-retry')).toBe(true);

    await client.disconnect();
  });

  it('gives up after the retry budget instead of hammering the provider', async () => {
    const client = await makeClient();
    const browser = new Browser(client, makeMatch({ session_id: 'sess-budget' }), null);
    client._activeBrowsers.set('sess-budget', browser);

    // Burn the budget. `_initP2P` keeps an in-flight attempt registered, so
    // simulate a finished failure by clearing the session between retries.
    for (let i = 0; i < 8; i++) {
      client._retryP2p('sess-budget', 'test');
      await vi.advanceTimersByTimeAsync(50);
      (client as any)._p2pSessions.delete('sess-budget');
      (client as any)._p2pLast.delete('sess-budget');
      (client as any)._p2pInitializing.delete('sess-budget');
    }

    expect((client as any)._p2pGaveUp.has('sess-budget')).toBe(true);
    // Further retries are refused — no new offer.
    const ws = MockWebSocket.last();
    const before = ws.sent.length;
    client._retryP2p('sess-budget', 'test');
    await vi.advanceTimersByTimeAsync(200);
    const offersAfter = ws.sent.slice(before).filter((m: Record<string, unknown>) => m.type === 'webrtc.offer');
    expect(offersAfter).toHaveLength(0);

    await client.disconnect();
  });

  it('does not retry for a session that is already live on P2P', async () => {
    const client = await makeClient();
    const browser = new Browser(client, makeMatch({ session_id: 'sess-live' }), null);
    client._activeBrowsers.set('sess-live', browser);
    client._p2pSessions.set('sess-live', { cmdDcOpen: true, isConnected: true, close: vi.fn().mockResolvedValue(undefined) } as any);

    client._retryP2p('sess-live', 'test');
    expect((client as any)._p2pAttempts.has('sess-live')).toBe(false);

    await client.disconnect();
  });
});
