/**
 * `vault apply --session` and `wait` must run on the daemon's connection.
 *
 * Both used to run one-shot: the CLI opened its OWN relay socket while the
 * daemon held the same rental. Two sockets under one agent token are the exact
 * shape that made a renter's commands go out while the responses landed on the
 * other connection — the reported "CDP timed out after 30s, session is alive".
 * These endpoints replay the profile / watch the rental over the session's
 * existing client, so no second socket is ever opened.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DaemonServer } from '../src/daemon.js';

vi.mock('ws', async () => {
  const { MockWebSocket } = await import('./helpers.js');
  return { default: MockWebSocket, WebSocket: MockWebSocket };
});

describe('daemon vault routing', () => {
  let server: DaemonServer;

  beforeEach(() => {
    server = new DaemonServer('127.0.0.1', 18997);
  });

  it('replays a vault profile on the session\'s existing browser', async () => {
    const restore = vi.fn().mockResolvedValue(undefined);
    const browser = { vault: { restore }, sessionId: 'sess-1' };
    (server as any)._sessions.set('sess-1', { client: {}, browser });

    const res = await (server as any)._handleVaultApply({ session_id: 'sess-1', vault_id: 28 });

    expect(restore).toHaveBeenCalledWith(28);
    expect(res).toEqual({ ok: true, session_id: 'sess-1', vault_session_id: 28 });
  });

  it('snapshots a vault profile on the session\'s existing browser', async () => {
    const save = vi.fn().mockResolvedValue(99);
    const browser = { vault: { save }, sessionId: 'sess-2' };
    (server as any)._sessions.set('sess-2', { client: {}, browser });

    const res = await (server as any)._handleVaultSave({
      session_id: 'sess-2', label: 'lbl', include_session_storage: true, overwrite: false,
    });

    expect(save).toHaveBeenCalledOnce();
    expect(res).toEqual({ ok: true, id: 99, session_id: 'sess-2' });
  });

  it('waits on the held session and releases its client afterwards', async () => {
    const waitUntilEnded = vi.fn().mockResolvedValue('user_stop');
    const browser = { waitUntilEnded };
    const client = { disconnect: vi.fn().mockResolvedValue(undefined) };
    (server as any)._sessions.set('sess-3', { client, browser });
    (server as any)._clients.set('key', client);

    const res = await (server as any)._handleWait({ session_id: 'sess-3' });

    expect(waitUntilEnded).toHaveBeenCalledOnce();
    expect(res).toEqual({ ended: true, reason: 'user_stop' });
    expect((server as any)._sessions.has('sess-3')).toBe(false);
  });

  it('refuses an unknown session instead of opening a new one', async () => {
    await expect((server as any)._handleVaultApply({ session_id: 'nope', vault_id: 1 }))
      .rejects.toThrow(/session not found/i);
  });
});
