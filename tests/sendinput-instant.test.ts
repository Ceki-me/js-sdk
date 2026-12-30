/**
 * sendInput() is the live-canvas input path (mouse down/up/move/wheel,
 * keyboard keydown/keyup). Input comes from a human who is already moving
 * their own mouse, so it must carry the `_ceki_instant` marker: that tells
 * the extension to skip its synthetic mouse-trajectory humanizer, whose
 * 0.5-1.5s press delay lets the release overtake the press.
 *
 * These tests pin two things:
 *   1. every command produced by sendInput() carries `_ceki_instant: true`,
 *      on BOTH transports (WS and P2P ceki-cmd DC);
 *   2. the humanized agent API (click/type/scroll) stays without the marker,
 *      and click(..., {human:false}) keeps its `_ceki_raw` semantics.
 *
 * The pure converter `toCdpInputCommands()` is intentionally NOT changed:
 * its contract stays a plain payload -> CDP mapping without the marker.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockWebSocket, makeMatch } from './helpers.js';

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

import { Browser, toCdpInputCommands } from '../src/browser.js';
import { Client } from '../src/client.js';

let client: Client;
let ws: MockWebSocket;
let browser: Browser;

beforeEach(async () => {
  MockWebSocket.reset();
  vi.useFakeTimers();
  process.env.CEKI_HUMAN_DISABLE = '1';

  const p = Client.create('key', { reconnect: false });
  await vi.advanceTimersByTimeAsync(1);
  client = await p;
  ws = MockWebSocket.last();

  browser = new Browser(client, makeMatch(), null);
  client._activeBrowsers.set(browser.sessionId, browser);
});

afterEach(() => {
  client._activeBrowsers.clear();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  delete process.env.CEKI_HUMAN_DISABLE;
});

/** Collect the CDP messages the browser sent over the WS transport. */
function sentOverWs(): Record<string, unknown>[] {
  return ws.sent.filter((m) => m.type === 'cdp');
}

/**
 * Route this session over a fake P2P ceki-cmd DataChannel and collect the
 * messages that go through it. Mirrors what Client.p2pFor() hands Browser.
 */
function useFakeP2p(): Record<string, unknown>[] {
  const sent: Record<string, unknown>[] = [];
  const fake = {
    sendCdp: vi.fn(async (msg: Record<string, unknown>) => {
      sent.push(msg);
    }),
    waitForDcOpen: vi.fn(async () => {}),
  };
  (client as unknown as { _p2pSessions: Map<string, unknown> })
    ._p2pSessions.set(browser.sessionId, fake);
  return sent;
}

/** Stub send() so the humanized API paths do not wait on a CDP response. */
function stubSend(): Record<string, unknown>[] {
  const sent: Record<string, unknown>[] = [];
  vi.spyOn(browser, 'send').mockImplementation((async (
    cdp: { method: string; params?: Record<string, unknown> },
  ) => {
    sent.push({ method: cdp.method, params: cdp.params ?? {} });
    return {};
  }) as never);
  return sent;
}

const MOUSE_CASES: { name: string; payload: Record<string, unknown>; cdpType: string }[] = [
  { name: 'down', payload: { type: 'mouse', action: 'down', x: 800, y: 600, button: 0, clickCount: 1 }, cdpType: 'mousePressed' },
  { name: 'up', payload: { type: 'mouse', action: 'up', x: 800, y: 600, button: 0, clickCount: 1 }, cdpType: 'mouseReleased' },
  { name: 'move', payload: { type: 'mouse', action: 'move', x: 795, y: 598 }, cdpType: 'mouseMoved' },
  { name: 'wheel', payload: { type: 'mouse', action: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: -120 }, cdpType: 'mouseWheel' },
];

const KEY_CASES: { name: string; payload: Record<string, unknown>; cdpType: string }[] = [
  { name: 'keydown', payload: { type: 'keyboard', action: 'keydown', key: 'a', keyCode: 65 }, cdpType: 'keyDown' },
  { name: 'keyup', payload: { type: 'keyboard', action: 'keyup', key: 'a', keyCode: 65 }, cdpType: 'keyUp' },
];

describe('sendInput() marks commands with _ceki_instant (WS transport)', () => {
  for (const { name, payload, cdpType } of MOUSE_CASES) {
    it(`mouse ${name} → Input.dispatchMouseEvent(${cdpType}) carries _ceki_instant: true`, async () => {
      await browser.sendInput(payload);

      const msgs = sentOverWs().filter((m) => m.method === 'Input.dispatchMouseEvent');
      expect(msgs).toHaveLength(1);
      const params = msgs[0].params as Record<string, unknown>;
      expect(params.type).toBe(cdpType);
      expect(params._ceki_instant).toBe(true);
    });
  }

  it('mouse click expands to press+release, both with _ceki_instant: true', async () => {
    await browser.sendInput({ type: 'mouse', action: 'click', x: 100, y: 100, button: 0, clickCount: 1 });

    const msgs = sentOverWs().filter((m) => m.method === 'Input.dispatchMouseEvent');
    expect(msgs.map((m) => (m.params as Record<string, unknown>).type)).toEqual([
      'mousePressed',
      'mouseReleased',
    ]);
    for (const m of msgs) {
      expect((m.params as Record<string, unknown>)._ceki_instant).toBe(true);
    }
  });

  for (const { name, payload, cdpType } of KEY_CASES) {
    it(`keyboard ${name} → Input.dispatchKeyEvent(${cdpType}) carries _ceki_instant: true`, async () => {
      await browser.sendInput(payload);

      const msgs = sentOverWs().filter((m) => m.method === 'Input.dispatchKeyEvent');
      expect(msgs).toHaveLength(1);
      const params = msgs[0].params as Record<string, unknown>;
      expect(params.type).toBe(cdpType);
      expect(params._ceki_instant).toBe(true);
    });
  }

  it('keyboard keypress expands to down+up, both with _ceki_instant: true', async () => {
    await browser.sendInput({ type: 'keyboard', action: 'keypress', key: 'a', keyCode: 65 });

    const msgs = sentOverWs().filter((m) => m.method === 'Input.dispatchKeyEvent');
    expect(msgs.map((m) => (m.params as Record<string, unknown>).type)).toEqual(['keyDown', 'keyUp']);
    for (const m of msgs) {
      expect((m.params as Record<string, unknown>)._ceki_instant).toBe(true);
    }
  });
});

describe('sendInput() marks commands with _ceki_instant (P2P DC transport)', () => {
  for (const { name, payload, cdpType } of [...MOUSE_CASES, ...KEY_CASES]) {
    it(`${name} goes over the ceki-cmd DC with _ceki_instant: true`, async () => {
      const dcSent = useFakeP2p();

      await browser.sendInput(payload);

      expect(sentOverWs().filter((m) => m.method === 'Input.dispatchMouseEvent')).toHaveLength(0);
      expect(dcSent).toHaveLength(1);
      const params = dcSent[0].params as Record<string, unknown>;
      expect(params.type).toBe(cdpType);
      expect(params._ceki_instant).toBe(true);
    });
  }

  it('uses the DC (not WS) for the whole click gesture', async () => {
    const dcSent = useFakeP2p();

    await browser.sendInput({ type: 'mouse', action: 'down', x: 800, y: 600, button: 0, clickCount: 1 });
    await browser.sendInput({ type: 'mouse', action: 'up', x: 800, y: 600, button: 0, clickCount: 1 });

    expect(dcSent).toHaveLength(2);
    expect(sentOverWs()).toHaveLength(0);
    for (const m of dcSent) {
      expect(m.method).toBe('Input.dispatchMouseEvent');
      expect((m.params as Record<string, unknown>)._ceki_instant).toBe(true);
    }
  });
});

describe('toCdpInputCommands() stays a plain converter', () => {
  it('does not add _ceki_instant to converted params', () => {
    const cmds = toCdpInputCommands({ type: 'mouse', action: 'down', x: 1, y: 2 });
    expect(cmds).toHaveLength(1);
    expect(cmds[0].params).not.toHaveProperty('_ceki_instant');
  });
});

describe('humanized agent API is not affected by the marker', () => {
  it('click() sends mousePressed + mouseReleased without _ceki_instant', async () => {
    const sent = stubSend();

    await browser.click(100, 200);

    const mouse = sent.filter((m) => m.method === 'Input.dispatchMouseEvent');
    expect(mouse).toHaveLength(2);
    for (const m of mouse) {
      expect(m.params as Record<string, unknown>).not.toHaveProperty('_ceki_instant');
    }
  });

  it('click(..., {human:false}) keeps _ceki_raw on the press and no _ceki_instant', async () => {
    const sent = stubSend();

    await browser.click(100, 200, { human: false });

    const pressed = sent.find(
      (m) => m.method === 'Input.dispatchMouseEvent'
        && (m.params as Record<string, unknown>).type === 'mousePressed',
    );
    expect(pressed).toBeDefined();
    const pressedParams = pressed!.params as Record<string, unknown>;
    expect(pressedParams._ceki_raw).toBe(true);
    expect(pressedParams).not.toHaveProperty('_ceki_instant');

    const released = sent.find(
      (m) => m.method === 'Input.dispatchMouseEvent'
        && (m.params as Record<string, unknown>).type === 'mouseReleased',
    );
    expect(released).toBeDefined();
    expect((released!.params as Record<string, unknown>)).not.toHaveProperty('_ceki_instant');
  });

  it('type() -> Ceki.typeText without _ceki_instant', async () => {
    const sent = stubSend();

    await browser.type('hello');

    const typeMsgs = sent.filter((m) => m.method === 'Ceki.typeText');
    expect(typeMsgs).toHaveLength(1);
    expect(typeMsgs[0].params as Record<string, unknown>).not.toHaveProperty('_ceki_instant');
  });

  it('scroll() -> mouseWheel without _ceki_instant', async () => {
    const sent = stubSend();

    await browser.scroll({ x: 10, y: 20, deltaY: -300 });

    const wheel = sent.find((m) => m.method === 'Input.dispatchMouseEvent');
    expect(wheel).toBeDefined();
    const params = wheel!.params as Record<string, unknown>;
    expect(params.type).toBe('mouseWheel');
    expect(params).not.toHaveProperty('_ceki_instant');
  });
});
