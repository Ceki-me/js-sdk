/**
 * The daemon must hold ONE relay client per API key, not one per rent.
 *
 * A client per rent means a fresh WebSocket per rent under the same token. The
 * relay addresses a renter by id, so the newest socket takes over delivery and
 * the older rentals stop receiving their cdp_responses — "CDP timed out after
 * 30s while the session is alive". The python daemon already shares the client
 * for this exact reason.
 *
 * The shared client has to be CONNECTED: a `new Client(...)` without
 * `_connect()` has `_ws = null` and every rent fails with
 * `ConnectionLost('WebSocket not connected')` before it reaches the network
 * (the 1.27.0 regression — the daemon answered every /rent with that error and
 * the CLI fell back to a one-shot rent, leaving the session unknown to the
 * daemon). These tests therefore drive the real `_handleRent` over the
 * WebSocket mock, not just the cache identity.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DaemonServer } from '../src/daemon.js';
import { Client } from '../src/client.js';
import { ConnectionLost } from '../src/errors.js';
import { MockWebSocket } from './helpers.js';

// The factory is hoisted above imports — pull the mock in lazily inside it.
vi.mock('ws', async () => {
  const { MockWebSocket } = await import('./helpers.js');
  return { default: MockWebSocket, WebSocket: MockWebSocket };
});

vi.mock('../src/state.js', () => ({
  saveSession: vi.fn(),
  loadSession: vi.fn(() => null),
  deleteSession: vi.fn(),
  getLastSeenTs: vi.fn(() => null),
  updateLastSeenTs: vi.fn(),
}));

/** Wait until `predicate` is true (or fail after ~1s). */
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('until: condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Answer a rent on the most recent mock socket: rent_pending then match. */
function answerRent(ws: MockWebSocket, scheduleId: number, sessionId: string, eventId = 'evt-1'): void {
  ws.receive({ type: 'rent_pending', event_id: eventId });
  ws.receive({
    type: 'match',
    event_id: eventId,
    schedule_id: scheduleId,
    session_id: sessionId,
    chat_topic_id: 'topic-1',
    provider_user_id: 7,
    browser_info: { userAgent: 'test' },
  });
}

describe('DaemonServer shared client', () => {
  let server: DaemonServer;

  beforeEach(() => {
    MockWebSocket.reset();
    process.env.CEKI_FORCE_WS = '1';
    process.env.CEKI_HUMAN_DISABLE = '1';
    server = new DaemonServer('127.0.0.1', 18998);
  });

  afterEach(() => {
    delete process.env.CEKI_FORCE_WS;
    delete process.env.CEKI_HUMAN_DISABLE;
  });

  it('reuses the same connected client for every rent on one API key', async () => {
    const first = await (server as any)._clientFor('key-A');
    expect(first.isConnected).toBe(true);
    const second = await (server as any)._clientFor('key-A');
    const other = await (server as any)._clientFor('key-B');

    expect(second).toBe(first);
    expect(other).not.toBe(first);
    expect((server as any)._clients.size).toBe(2);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('replaces a cached client whose socket is dead', async () => {
    const first = await (server as any)._clientFor('key-A');
    MockWebSocket.last().readyState = 3; // CLOSED — the cached client is a husk

    expect(first.isConnected).toBe(false);
    const second = await (server as any)._clientFor('key-A');

    expect(second).not.toBe(first);
    expect(second.isConnected).toBe(true);
    expect((server as any)._clients.get('key-A')).toBe(second);
  });

  it('rents over the shared client socket and registers the session', async () => {
    const rentPromise = (server as any)._handleRent({ api_key: 'key-A', schedule: 42 });

    await until(() => MockWebSocket.instances.length === 1);
    const ws = MockWebSocket.last();
    await until(() => ws.sent.some((m) => m.type === 'rent'));
    expect(ws.sent).toContainEqual({ type: 'rent', browser_id: 42, mode: 'incognito' });

    answerRent(ws, 42, 'sess-123');
    const result = await rentPromise;

    expect(result.session_id).toBe('sess-123');
    expect(result.schedule_id).toBe(42);
    expect((server as any)._sessions.has('sess-123')).toBe(true);
    // The daemon that holds the session is the connected client of the rent.
    expect((server as any)._sessions.get('sess-123').client.isConnected).toBe(true);
  });

  it('recreates the client and retries once when rent loses the connection', async () => {
    const first = await (server as any)._clientFor('key-A');
    const rentSpy = vi.spyOn(Client.prototype, 'rent').mockImplementationOnce(async () => {
      throw new ConnectionLost('WebSocket not connected');
    });

    try {
      const rentPromise = (server as any)._handleRent({ api_key: 'key-A', schedule: 42 });

      // The failed client was dropped and a fresh socket opened for the retry.
      await until(() => MockWebSocket.instances.length === 2);
      const retryWs = MockWebSocket.last();
      await until(() => retryWs.sent.some((m) => m.type === 'rent'));

      expect((server as any)._clients.get('key-A')).not.toBe(first);
      expect(rentSpy).toHaveBeenCalledTimes(2);

      answerRent(retryWs, 42, 'sess-retry');
      const result = await rentPromise;

      expect(result.session_id).toBe('sess-retry');
      expect((server as any)._sessions.has('sess-retry')).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not retry an ordinary rent refusal (provider_offline)', async () => {
    const rentPromise = (server as any)._handleRent({ api_key: 'key-A', schedule: 42 });
    await until(() => MockWebSocket.instances.length === 1);
    const ws = MockWebSocket.last();
    await until(() => ws.sent.some((m) => m.type === 'rent'));

    ws.receive({ type: 'rent.error', event_id: 'evt-1', code: 'provider_offline', message: 'offline' });
    await expect(rentPromise).rejects.toThrow(/offline/i);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('releases the client once its last session is gone', async () => {
    const client = await (server as any)._clientFor('key-A');
    const browser = { close: vi.fn().mockResolvedValue(undefined) };
    (server as any)._sessions.set('sess-1', { client, browser });

    // Still in use — must stay.
    await (server as any)._maybeReleaseClient(client);
    expect((server as any)._clients.get('key-A')).toBe(client);

    (server as any)._sessions.clear();
    await (server as any)._maybeReleaseClient(client);
    expect((server as any)._clients.has('key-A')).toBe(false);
  });
});
