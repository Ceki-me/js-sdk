/**
 * `ceki provider down --all` must actually stop every registered provider.
 *
 * `--all` is parsed into flags, not positional, so the old check
 * (`positional[0]` / `name === '--all'`) never saw it: the command printed the
 * usage error and exited 1.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const downMock = vi.fn(async (name: string) => ({ ok: true, removed: true }));
const loadMock = vi.fn();

vi.mock('../src/provider.js', () => ({
  PROVIDER_HELP: 'help',
  ProviderError: class extends Error {},
  containerRunning: vi.fn(async () => true),
  downProvider: (name: string) => downMock(name),
  findProvider: vi.fn(() => undefined),
  loadRegistry: () => loadMock(),
  providerLogs: vi.fn(async () => ''),
  runProvider: vi.fn(),
}));

import { cmdProvider } from '../src/provider-cli.js';

beforeEach(() => {
  downMock.mockClear();
  loadMock.mockReset();
  loadMock.mockReturnValue([
    { name: 'p1', container: 'ceki-provider-p1' },
    { name: 'p2', container: 'ceki-provider-p2' },
  ]);
});

describe('provider down --all', () => {
  it('stops every registered provider', async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => {
      writes.push(s);
      return true;
    }) as never);
    try {
      const code = await cmdProvider(['down', '--all']);
      expect(code).toBe(0);
      expect(downMock.mock.calls.map((c) => c[0])).toEqual(['p1', 'p2']);
      expect(writes.join('')).toContain('"stopped"');
    } finally {
      spy.mockRestore();
    }
  });

  it('still reports usage when neither a name nor --all is given', async () => {
    const errs: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => {
      errs.push(s);
      return true;
    }) as never);
    try {
      const code = await cmdProvider(['down']);
      expect(code).toBe(1);
      expect(errs.join('')).toContain('Usage:');
      expect(downMock).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
