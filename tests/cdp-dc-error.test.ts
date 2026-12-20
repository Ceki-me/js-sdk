/**
 * A CDP error on the P2P DataChannel must reject the command, not resolve null.
 *
 * The relay's WS echo says `{type:'cdp_response', ok:false, error}`, but the
 * extension's DataChannel reply is `{type:'cdp-response', id, error}` with no
 * `ok` field. `_onCdpResponse` only checked `ok === false`, so a blocked
 * method / no_session / cdp_unrecoverable over P2P looked like a successful
 * `null` — a silent wrong answer that depended on which transport carried the
 * command.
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

let client: Client;
let browser: Browser;
let ws: MockWebSocket;

beforeEach(async () => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';
  process.env.CEKI_FORCE_WS = '1';

  const p = Client.create('key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  client = await p;
  ws = MockWebSocket.last();
  browser = new Browser(client, makeMatch({ session_id: 'sess-dc' }), null);
  client._activeBrowsers.set(browser.sessionId, browser);
});

afterEach(() => {
  client._activeBrowsers.clear();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
  delete process.env.CEKI_FORCE_WS;
});

describe('CDP response error envelopes', () => {
  it('rejects a DataChannel error that has no `ok` field', async () => {
    const sendP = browser.send({ method: 'Runtime.evaluate', params: { expression: '1 + 1' } });
    const msg = ws.sent.find((m) => m.type === 'cdp');

    // Extension p2p-manager.ts shape: type with a dash, error, no `ok`.
    browser._onCdpResponse(
      { type: 'cdp-response', id: msg!.id, error: { code: -32601, message: 'blocked' } },
      'dc',
    );

    await expect(sendP).rejects.toThrow(/blocked/);
  });

  it('rejects a WS error with ok:false (existing shape)', async () => {
    const sendP = browser.send({ method: 'Page.navigate' });
    const msg = ws.sent.find((m) => m.type === 'cdp');

    browser._onCdpResponse(
      { type: 'cdp_response', session_id: 'sess-dc', id: msg!.id, ok: false, error: { code: -1, message: 'no_session' } },
      'ws',
    );

    await expect(sendP).rejects.toThrow(/no_session/);
  });

  it('still resolves a successful response that carries no error', async () => {
    const sendP = browser.send({ method: 'Runtime.evaluate', params: { expression: '1 + 1' } });
    const msg = ws.sent.find((m) => m.type === 'cdp');

    browser._onCdpResponse({ type: 'cdp_response', id: msg!.id, result: { value: 2 } }, 'ws');

    await expect(sendP).resolves.toEqual({ value: 2 });
  });
});

describe('synchronous send failure', () => {
  it('rejects immediately and does not arm a phantom timeout', async () => {
    // The socket is gone: _wsSend throws synchronously.
    ws.readyState = 3;

    const sendP = browser.send({ method: 'Page.navigate' });
    await expect(sendP).rejects.toThrow(/not connected/i);
    expect((browser as any)._pendingCdp.size).toBe(0);

    // Advancing well past the 30s command timeout must not count the
    // never-sent command toward the give-up streak.
    await vi.advanceTimersByTimeAsync(31_000);
    expect((browser as any)._failedCommands).toBe(0);
    expect((browser as any)._endedReason).toBeNull();
  });
});

describe('chat sendImage sync send failure', () => {
  it('rejects immediately and clears the pending send timer', async () => {
    ws.readyState = 3;
    const sendP = browser.chat.sendImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
    await expect(sendP).rejects.toThrow(/not connected/i);
    expect((browser.chat as any)._pendingSends.size).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
  });
});
