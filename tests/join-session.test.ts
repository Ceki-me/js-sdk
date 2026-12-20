/**
 * joinSession(): joining an already-running session as a controller.
 *
 * The relay's `join` message (renterRouter handle join) is what the web UI
 * takes when an invitation / "join" link points at a live session: the session
 * already exists, the caller is a renter of it (not the biller), and the relay
 * answers `join_ok` with just the session id. There is no POST /api/sessions
 * and no rent in this flow, so calling rent(null) — which now throws — was
 * the wrong door.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
import { CekiBrowserError, SessionNotFound, TimeoutError } from '../src/errors.js';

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

async function createClient(): Promise<Client> {
  const p = Client.create('test-key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  return p;
}

describe('joinSession()', () => {
  it('sends join with session_id and resolves a Browser on join_ok', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const p = client.joinSession('sess-join-1', { scheduleId: 42 });
    expect(ws.sent).toContainEqual({ type: 'join', session_id: 'sess-join-1' });
    // No rent: the session already exists.
    expect(ws.sent.some(m => m.type === 'rent')).toBe(false);

    ws.receive({ type: 'join_ok', session_id: 'sess-join-1' });

    const browser = await p;
    expect(browser.sessionId).toBe('sess-join-1');
    expect(browser.scheduleId).toBe(42);
    expect(browser.chatTopicId).toBeNull();
  });

  it('takes metadata from join_ok when the relay includes it', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const p = client.joinSession('sess-join-2');
    ws.receive({
      type: 'join_ok',
      session_id: 'sess-join-2',
      schedule_id: 77,
      chat_topic_id: 'topic-9',
      provider_user_id: 5,
    });

    const browser = await p;
    expect(browser.scheduleId).toBe(77);
    expect(browser.chatTopicId).toBe('topic-9');
    expect(browser.providerUserId).toBe(5);
  });

  it('scheduleId defaults to 0 when neither join_ok nor opts carries it', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const p = client.joinSession('sess-join-3');
    ws.receive({ type: 'join_ok', session_id: 'sess-join-3' });

    const browser = await p;
    expect(browser.scheduleId).toBe(0);
  });

  it('rejects with SessionNotFound on error session_not_found', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const p = client.joinSession('sess-missing');
    ws.receive({ type: 'error', code: -1014, message: 'session_not_found' });

    await expect(p).rejects.toBeInstanceOf(SessionNotFound);
  });

  it('rejects with CekiBrowserError on session_limit_user', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const p = client.joinSession('sess-busy');
    ws.receive({ type: 'error', code: -1015, message: 'session_limit_user' });

    await expect(p).rejects.toBeInstanceOf(CekiBrowserError);
    await expect(p).rejects.toThrow('session_limit_user');
  });

  it('rejects with TimeoutError after 20s when the relay never answers', async () => {
    const client = await createClient();

    const p = client.joinSession('sess-slow').catch(e => e);
    await vi.advanceTimersByTimeAsync(21_000);

    const err = await p;
    expect(err).toBeInstanceOf(TimeoutError);
  });

  it('rejects with ConnectionLost when the socket is closed before send', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();
    ws.readyState = 3;

    await expect(client.joinSession('sess-closed')).rejects.toThrow(/WebSocket not connected/);
  });

  it('disconnect() rejects an in-flight join', async () => {
    const client = await createClient();

    const p = client.joinSession('sess-pending').catch(e => e);
    await client.disconnect();

    const err = await p;
    expect(err).toBeInstanceOf(CekiBrowserError);
    expect((err as Error).message).toContain('disconnected');
  });
});
