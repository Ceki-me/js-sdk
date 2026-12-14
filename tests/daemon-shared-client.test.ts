/**
 * The daemon must hold ONE relay client per API key, not one per rent.
 *
 * A client per rent means a fresh WebSocket per rent under the same token. The
 * relay addresses a renter by id, so the newest socket takes over delivery and
 * the older rentals stop receiving their cdp_responses — "CDP timed out after
 * 30s while the session is alive". The python daemon already shares the client
 * for this exact reason.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DaemonServer } from '../src/daemon.js';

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

describe('DaemonServer shared client', () => {
  let server: DaemonServer;

  beforeEach(() => {
    server = new DaemonServer('127.0.0.1', 18998);
  });

  it('reuses the same client for every rent on one API key', () => {
    const first = (server as any)._clientFor('key-A');
    const second = (server as any)._clientFor('key-A');
    const other = (server as any)._clientFor('key-B');

    expect(second).toBe(first);
    expect(other).not.toBe(first);
    expect((server as any)._clients.size).toBe(2);
  });

  it('releases the client once its last session is gone', async () => {
    const client = (server as any)._clientFor('key-A');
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
