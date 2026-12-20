/**
 * Parallel rent() calls on one client must not cross or overwrite each other.
 *
 * The daemon shares one client across every worker on an API key, so parallel
 * rents are the normal case. `_pendingRents` used to be keyed by schedule, and
 * `rent_pending` bound its event_id to the first unbound pending without
 * looking at schedule_id:
 *  - two rents for different schedules whose rent_pending frames arrive out of
 *    order (the relay handles rents asynchronously) got each other's event_id
 *    and each other's session_id;
 *  - two rents for the same schedule (idempotent resume) overwrote the first
 *    pending, so the first caller hung until the 90s timeout.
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
import { TimeoutError } from '../src/errors.js';

async function createClient(): Promise<Client> {
  const p = Client.create('test-key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  return p;
}

function match(ws: MockWebSocket, eventId: string, scheduleId: number, sessionId: string): void {
  ws.receive({
    type: 'match',
    event_id: eventId,
    schedule_id: scheduleId,
    session_id: sessionId,
    chat_topic_id: null,
    provider_user_id: 7,
    browser_info: {},
  });
}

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

describe('parallel rent()', () => {
  it('keeps two schedules apart when rent_pending arrives out of order with schedule_id', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const a = client.rent(101);
    const b = client.rent(202);

    // rent_pending for 202 arrives first: the schedule_id says whose event it is.
    ws.receive({ type: 'rent_pending', event_id: 'evt-B', schedule_id: 202 });
    ws.receive({ type: 'rent_pending', event_id: 'evt-A', schedule_id: 101 });

    match(ws, 'evt-A', 101, 'sess-A');
    match(ws, 'evt-B', 202, 'sess-B');

    const [ba, bb] = await Promise.all([a, b]);
    expect(ba.sessionId).toBe('sess-A');
    expect(ba.scheduleId).toBe(101);
    expect(bb.sessionId).toBe('sess-B');
    expect(bb.scheduleId).toBe(202);
  });

  it('keeps two schedules apart when the relay sends no schedule_id in rent_pending', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const a = client.rent(101);
    const b = client.rent(202);

    // Legacy shape (no schedule_id on rent_pending): the first pending takes
    // the first event, the second the second. A match carrying a different
    // schedule than the event was bound to is attributed by schedule, not by
    // the crossed event id.
    ws.receive({ type: 'rent_pending', event_id: 'evt-B' }); // really belongs to 202
    ws.receive({ type: 'rent_pending', event_id: 'evt-A' }); // really belongs to 101

    match(ws, 'evt-A', 101, 'sess-A');
    match(ws, 'evt-B', 202, 'sess-B');

    const [ba, bb] = await Promise.all([a, b]);
    expect(ba.sessionId).toBe('sess-A');
    expect(bb.sessionId).toBe('sess-B');
  });

  it('two concurrent rents of the same schedule both resolve (no overwrite)', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const a = client.rent(42);
    const b = client.rent(42);

    // The idempotent resume answers both with the same session.
    ws.receive({ type: 'rent_pending', event_id: 'e1', schedule_id: 42 });
    ws.receive({ type: 'rent_pending', event_id: 'e2', schedule_id: 42 });
    match(ws, 'e1', 42, 'sess-same');
    match(ws, 'e2', 42, 'sess-same');

    const [ba, bb] = await Promise.all([a, b]);
    expect(ba.sessionId).toBe('sess-same');
    expect(bb.sessionId).toBe('sess-same');
  });

  it('a rent error reaches the matching caller, not just the oldest pending', async () => {
    const client = await createClient();
    const ws = MockWebSocket.last();

    const a = client.rent(101);
    const b = client.rent(202);

    ws.receive({ type: 'rent_pending', event_id: 'evt-A', schedule_id: 101 });
    ws.receive({ type: 'rent_pending', event_id: 'evt-B', schedule_id: 202 });
    ws.receive({
      type: 'rent.error',
      event_id: 'evt-B',
      schedule_id: 202,
      code: 'browser_busy',
      message: 'Browser is currently in use',
    });

    await expect(b).rejects.toThrow(/in use/i);
    // A is still waiting and resolves on its own match.
    match(ws, 'evt-A', 101, 'sess-A');
    expect((await a).sessionId).toBe('sess-A');
  });

  it('disconnect() rejects an in-flight rent instead of leaving it hanging', async () => {
    const client = await createClient();

    const pending = client.rent(42);
    await client.disconnect();

    await expect(pending).rejects.toThrow(/disconnected/i);
    // No later timeout fires for the same promise.
    await vi.advanceTimersByTimeAsync(100_000);
    await expect(pending).rejects.not.toBeInstanceOf(TimeoutError);
  });
});
