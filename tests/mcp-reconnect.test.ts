/**
 * `ceki mcp` must retry the relay connection after a transient failure.
 *
 * `ensureClient()` cached `connectError` forever: one failed connect poisoned
 * every later tool call until the MCP process was restarted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const connectMock = vi.fn();

vi.mock('../src/client.js', () => ({
  connect: (...args: unknown[]) => connectMock(...args),
}));

import { CekiMcpServer } from '../src/mcp.js';

beforeEach(() => {
  connectMock.mockReset();
});

describe('MCP ensureClient', () => {
  it('reconnects after a transient connect failure', async () => {
    const client = { id: 'client-1' };
    connectMock
      .mockRejectedValueOnce(new Error('relay down'))
      .mockResolvedValueOnce(client);

    const server = CekiMcpServer.create('ag_test') as any;

    await expect(server.ensureClient()).rejects.toThrow(/relay down/);
    await expect(server.ensureClient()).resolves.toBe(client);
    expect(connectMock).toHaveBeenCalledTimes(2);
    // The cached client is reused once connected.
    await expect(server.ensureClient()).resolves.toBe(client);
    expect(connectMock).toHaveBeenCalledTimes(2);
  });
});
