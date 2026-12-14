/**
 * A dead socket is not the only way a rental stops working.
 *
 * The relay can keep the socket open while the provider stops answering: every
 * command then times out on a session that looks perfectly healthy from the
 * outside. Nothing used to stop it — the rental kept billing until a human
 * noticed. A streak of consecutive timeouts means the session is unreachable,
 * so it is ended the same way as an unrecoverable socket.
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

const MAX = 5; // MAX_FAILED_COMMANDS_BEFORE_GIVING_UP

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

async function setup(): Promise<{ client: Client; browser: Browser }> {
  const pending = Client.create('test-key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  const client = await pending;
  const browser = new Browser(client, makeMatch({ session_id: 'sess-unreachable' }), null);
  client._activeBrowsers.set('sess-unreachable', browser);
  return { client, browser };
}

describe('unreachable session', () => {
  it('ends the session after a streak of command timeouts', async () => {
    const { client, browser } = await setup();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);

    for (let i = 0; i < MAX; i++) browser._onCommandTimeout('Page.navigate');

    expect(browser._endedReason).toBe('commands_unreachable');
    expect(client._activeBrowsers.has('sess-unreachable')).toBe(false);
    const [url] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toContain('/api/sessions/sess-unreachable/end');

    vi.unstubAllGlobals();
  });

  it('a success in between resets the streak', async () => {
    const { client, browser } = await setup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));

    browser._onCommandTimeout('Page.navigate');
    browser._onCommandTimeout('Page.navigate');
    browser._failedCommands = 0; // success resets it (see the CDP response path)
    browser._onCommandTimeout('Page.navigate');

    expect(browser._endedReason).toBeNull();
    expect(client._activeBrowsers.has('sess-unreachable')).toBe(true);

    vi.unstubAllGlobals();
  });

  it('only the unreachable session is ended, siblings keep running', async () => {
    const { client, browser } = await setup();
    const sibling = new Browser(client, makeMatch({ session_id: 'sess-sibling' }), null);
    client._activeBrowsers.set('sess-sibling', sibling);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));

    for (let i = 0; i < MAX; i++) browser._onCommandTimeout('Page.navigate');

    expect(client._activeBrowsers.has('sess-unreachable')).toBe(false);
    expect(client._activeBrowsers.has('sess-sibling')).toBe(true);

    vi.unstubAllGlobals();
  });
});
