/**
 * "session not found" on a live daemon.
 *
 * Every rental of one API key shares the daemon's single relay client. A rent
 * that timed out (90s) or lost its connection used to drop that client AND
 * every session registered on it — one worker's failed rent wiped every other
 * worker's live rental out of the registry, and every command on those
 * sessions answered `session not found` until the daemon was restarted.
 *
 * The registry must survive a replaced client: sessions are re-attached on the
 * replacement socket, a session the daemon never registered (one-shot rent, or
 * a late match after the rent timed out) can be adopted via `/adopt`, and a
 * session that ends on the relay is removed from the registry on its own.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DaemonServer } from '../src/daemon.js';
import { Client } from '../src/client.js';
import { MockWebSocket } from './helpers.js';
import { SessionNotFound, TimeoutError } from '../src/errors.js';

vi.mock('ws', async () => {
  const { MockWebSocket: Mock } = await import('./helpers.js');
  return { default: Mock, WebSocket: Mock };
});

vi.mock('../src/state.js', () => ({
  saveSession: vi.fn(),
  loadSession: vi.fn(() => null),
  deleteSession: vi.fn(),
  getLastSeenTs: vi.fn(() => null),
  updateLastSeenTs: vi.fn(),
}));

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('until: condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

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

function answerResume(ws: MockWebSocket, sessionId: string, scheduleId = 42): void {
  ws.receive({
    type: 'resume_ok',
    session_id: sessionId,
    schedule_id: scheduleId,
    chat_topic_id: 'topic-1',
    provider_user_id: 7,
    browser_info: { userAgent: 'test' },
  });
}

describe('daemon session registry', () => {
  let server: DaemonServer;

  beforeEach(() => {
    MockWebSocket.reset();
    process.env.CEKI_FORCE_WS = '1';
    process.env.CEKI_HUMAN_DISABLE = '1';
    server = new DaemonServer('127.0.0.1', 18996);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CEKI_FORCE_WS;
    delete process.env.CEKI_HUMAN_DISABLE;
  });

  it('_dropClient keeps the sessions other workers hold on the shared client', async () => {
    const client = await (server as any)._clientFor('key-A');
    const liveBrowser = { sessionId: 'sess-other', waitUntilEnded: () => new Promise(() => {}), close: vi.fn() };
    (server as any)._sessions.set('sess-other', { client, browser: liveBrowser });

    await (server as any)._dropClient('key-A', client);

    expect((server as any)._clients.has('key-A')).toBe(false);
    expect((server as any)._sessions.has('sess-other')).toBe(true);
    expect((server as any)._sessions.get('sess-other').browser).toBe(liveBrowser);
  });

  it('a rent timeout on one worker re-attaches the other session on the fresh client', async () => {
    const client = await (server as any)._clientFor('key-A');
    const ws1 = MockWebSocket.last();
    const liveBrowser = { sessionId: 'sess-other', scheduleId: 7, waitUntilEnded: () => new Promise(() => {}) };
    (server as any)._sessions.set('sess-other', { client, browser: liveBrowser });

    // The first worker's rent hangs until the 90s timeout.
    const rentSpy = vi.spyOn(Client.prototype, 'rent').mockImplementationOnce(async () => {
      throw new TimeoutError('Rent timed out after 90s');
    });

    const rentPromise = (server as any)._handleRent({ api_key: 'key-A', schedule: 42 });
    await until(() => MockWebSocket.instances.length === 2);
    const ws2 = MockWebSocket.last();
    await until(() => ws2.sent.some((m) => m.type === 'rent'));

    // The other worker's session was never dropped from the registry...
    expect((server as any)._sessions.has('sess-other')).toBe(true);
    // ...and it is resumed on the replacement socket with the same key.
    await until(() => ws2.sent.some((m) => m.type === 'resume' && m.session_id === 'sess-other'));
    answerResume(ws2, 'sess-other', 7);
    await until(() => (server as any)._sessions.get('sess-other').client !== client);

    // The retried rent completes on the new client as well.
    answerRent(ws2, 42, 'sess-new');
    const result = await rentPromise;
    expect(result.session_id).toBe('sess-new');
    expect(rentSpy).toHaveBeenCalledTimes(2);
    expect((server as any)._sessions.get('sess-other').client).toBe((server as any)._clients.get('key-A'));
    expect((server as any)._sessions.has('sess-new')).toBe(true);
    expect(ws1).not.toBe(ws2);
  });

  it('/adopt resumes a session the daemon does not know and registers it', async () => {
    const adoptPromise = (server as any)._handleAdopt({ session_id: 'sess-oneshot', api_key: 'key-A' });
    await until(() => MockWebSocket.instances.length === 1);
    const ws = MockWebSocket.last();
    await until(() => ws.sent.some((m) => m.type === 'resume' && m.session_id === 'sess-oneshot'));

    answerResume(ws, 'sess-oneshot', 55);
    const res = await adoptPromise;

    expect(res).toEqual({ session_id: 'sess-oneshot', adopted: true, schedule_id: 55 });
    expect((server as any)._sessions.has('sess-oneshot')).toBe(true);
    // A second /adopt for a held session does nothing (no second resume).
    const again = await (server as any)._handleAdopt({ session_id: 'sess-oneshot', api_key: 'key-A' });
    expect(again.adopted).toBe(false);
    expect(ws.sent.filter((m) => m.type === 'resume')).toHaveLength(1);
  });

  it('/adopt answers SessionNotFound when the relay says the rental is gone', async () => {
    const adoptPromise = (server as any)._handleAdopt({ session_id: 'sess-dead', api_key: 'key-A' });
    await until(() => MockWebSocket.instances.length === 1);
    const ws = MockWebSocket.last();
    await until(() => ws.sent.some((m) => m.type === 'resume'));
    ws.receive({ type: 'resume_failed', session_id: 'sess-dead', reason: 'not_found' });

    await expect(adoptPromise).rejects.toThrow(SessionNotFound);
    expect((server as any)._sessions.has('sess-dead')).toBe(false);
  });

  it('a late match with no pending rent is handed to the late-match listener', async () => {
    const client = await (server as any)._clientFor('key-A');
    const ws = MockWebSocket.last();
    const seen: any[] = [];
    client.onLateMatch((m: any) => seen.push(m));

    ws.receive({
      type: 'match',
      event_id: 'evt-late',
      schedule_id: 42,
      session_id: 'sess-late',
      chat_topic_id: 'topic-1',
      provider_user_id: 7,
      browser_info: {},
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].session_id).toBe('sess-late');
    expect(seen[0].schedule_id).toBe(42);
  });

  it('a late match no caller waited for is adopted into the registry', async () => {
    const client = await (server as any)._clientFor('key-A');
    const ws = MockWebSocket.last();

    ws.receive({
      type: 'match',
      event_id: 'evt-late',
      schedule_id: 42,
      session_id: 'sess-late',
      chat_topic_id: 'topic-1',
      provider_user_id: 7,
      browser_info: {},
    });
    await until(() => ws.sent.some((m) => m.type === 'resume' && m.session_id === 'sess-late'));
    answerResume(ws, 'sess-late', 42);
    await until(() => (server as any)._sessions.has('sess-late'));
    expect((server as any)._sessions.get('sess-late').client).toBe(client);
  });

  it('ends a session in the registry when the rental ends on the relay', async () => {
    const rentPromise = (server as any)._handleRent({ api_key: 'key-A', schedule: 42 });
    await until(() => MockWebSocket.instances.length === 1);
    const ws = MockWebSocket.last();
    await until(() => ws.sent.some((m) => m.type === 'rent'));
    answerRent(ws, 42, 'sess-ends');

    const res = await rentPromise;
    expect(res.session_id).toBe('sess-ends');
    expect((server as any)._sessions.has('sess-ends')).toBe(true);

    ws.receive({ type: 'session_ended', session_id: 'sess-ends', reason: 'reaped' });
    await until(() => !(server as any)._sessions.has('sess-ends'));
    // The client is released once no session is left.
    await until(() => !(server as any)._clients.has('key-A'));
  });
});

describe('daemon cold-start single-flight', () => {
  let server: DaemonServer;

  beforeEach(() => {
    MockWebSocket.reset();
    process.env.CEKI_FORCE_WS = '1';
    process.env.CEKI_HUMAN_DISABLE = '1';
    server = new DaemonServer('127.0.0.1', 18993);
  });

  afterEach(() => {
    delete process.env.CEKI_FORCE_WS;
    delete process.env.CEKI_HUMAN_DISABLE;
  });

  it('parallel _clientFor on a cold daemon opens exactly one relay socket', async () => {
    const [a, b, c] = await Promise.all([
      (server as any)._clientFor('key-A'),
      (server as any)._clientFor('key-A'),
      (server as any)._clientFor('key-A'),
    ]);

    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect((server as any)._clients.get('key-A')).toBe(a);
  });
});
