/**
 * `ceki chat <sid> next` through the daemon must wait up to --timeout and
 * must not hand the same message back twice.
 *
 * The daemon handler used to do one history() call and return null at once
 * (a busy loop instead of a wait), and the CLI's daemon path never stored
 * last_seen_ts, so once a message did come back it was returned on every call.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DaemonServer } from '../src/daemon.js';
import type { ChatMessage } from '../src/types.js';

vi.mock('ws', async () => {
  const { MockWebSocket } = await import('./helpers.js');
  return { default: MockWebSocket, WebSocket: MockWebSocket };
});

function msg(over: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    topic_id: 't1',
    sender_id: 7,
    text: 'hi',
    type: 'text',
    created_at: '2026-12-19T09:00:00Z',
    ...over,
  };
}

describe('daemon chat next', () => {
  let server: DaemonServer;
  let handlers: Array<(m: ChatMessage) => void>;
  let historyResult: ChatMessage[];

  beforeEach(() => {
    vi.useFakeTimers();
    server = new DaemonServer('127.0.0.1', 18995);
    handlers = [];
    historyResult = [];
    const chat = {
      history: vi.fn(async () => historyResult),
      onMessage: vi.fn((cb: (m: ChatMessage) => void) => { handlers.push(cb); }),
      offMessage: vi.fn((cb: (m: ChatMessage) => void) => {
        handlers = handlers.filter((h) => h !== cb);
      }),
      send: vi.fn(async () => ({ messageId: 'out-1', sentAt: '' })),
      sendImage: vi.fn(async () => ({ messageId: 'img-1', sentAt: '' })),
    };
    const browser = { sessionId: 'sess-chat', chat, waitUntilEnded: () => new Promise(() => {}), scheduleId: 1 };
    (server as any)._sessions.set('sess-chat', { client: {}, browser });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits up to timeout for a message instead of returning null at once', async () => {
    const p = (server as any)._handleChatNext({ session_id: 'sess-chat', timeout: 5 });
    let settled = false;
    void p.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    expect(handlers).toHaveLength(1);

    handlers[0](msg({ id: 'm-new', text: 'hello', created_at: '2026-12-19T09:05:00Z' }));
    const res = await p;
    expect(res).toEqual({ from: 7, text: 'hello', ts: '2026-12-19T09:05:00Z' });
    expect(handlers).toHaveLength(0); // listener removed
  });

  it('returns null when the timeout elapses with no message', async () => {
    const p = (server as any)._handleChatNext({ session_id: 'sess-chat', timeout: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).resolves.toBeNull();
    expect(handlers).toHaveLength(0);
  });

  it('returns an unread message from history immediately', async () => {
    historyResult = [msg({ id: 'm-unread', text: 'pending' })];
    const res = await (server as any)._handleChatNext({ session_id: 'sess-chat', timeout: 5, since: '2026-12-19T08:00:00Z' });
    expect(res).toEqual({ from: 7, text: 'pending', ts: '2026-12-19T09:00:00Z' });
    expect(handlers).toHaveLength(0);
  });

  it('send-image runs on the session\'s held browser with an optional text', async () => {
    const res = await (server as any)._handleChatSendImage({
      session_id: 'sess-chat', file_path: '/tmp/a.png', text: 'caption',
    });
    expect(res).toEqual({ message_id: 'img-1' });
    const browser = (server as any)._sessions.get('sess-chat').browser;
    expect(browser.chat.send).toHaveBeenCalledWith('caption');
    expect(browser.chat.sendImage).toHaveBeenCalledWith('/tmp/a.png');
  });
});

describe('daemon chat next: server ignores `since`', () => {
  let server: DaemonServer;
  let historyResult: ChatMessage[];

  beforeEach(() => {
    vi.useFakeTimers();
    server = new DaemonServer('127.0.0.1', 18994);
    historyResult = [];
    const chat = { history: vi.fn(async () => historyResult), onMessage: vi.fn(), offMessage: vi.fn() };
    const browser = { sessionId: 'sess-chat', chat, waitUntilEnded: () => new Promise(() => {}), scheduleId: 1 };
    (server as any)._sessions.set('sess-chat', { client: {}, browser });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('filters already-seen messages client-side and returns the newest unread', async () => {
    historyResult = [
      msg({ id: 'old', text: 'old', created_at: '2026-12-19T08:00:00Z' }),
      msg({ id: 'mid', text: 'mid', created_at: '2026-12-19T08:30:00Z' }),
      msg({ id: 'newest', text: 'newest', created_at: '2026-12-19T09:00:00Z' }),
    ];
    const res = await (server as any)._handleChatNext({
      session_id: 'sess-chat', timeout: 5, since: '2026-12-19T08:10:00Z',
    });
    expect(res).toEqual({ from: 7, text: 'newest', ts: '2026-12-19T09:00:00Z' });
  });

  it('returns null (waits) when every message is at or before since', async () => {
    historyResult = [msg({ id: 'old', text: 'old', created_at: '2026-12-19T08:00:00Z' })];
    const p = (server as any)._handleChatNext({
      session_id: 'sess-chat', timeout: 5, since: '2026-12-19T09:00:00Z',
    });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).resolves.toBeNull();
  });
});
