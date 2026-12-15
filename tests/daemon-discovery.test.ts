import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { DaemonServer, isRunning, pidFileFor } from '../src/daemon.js';

const TEST_HOST = '127.0.0.1';

/**
 * RED — daemon discovery must survive a daemon from the other SDK.
 *
 * The PID file is per-port now, which is right for *targeting* a process. But
 * discovery ("is a daemon up here?") must not depend on it: the Python daemon —
 * and any older `@ceki/sdk` build — still writes the single legacy
 * `/tmp/ceki-daemon.pid`. Requiring the per-port file makes `isRunning()` false
 * against a perfectly healthy Python daemon, so `rent`/`navigate` silently fall
 * back to a one-shot client instead of using it.
 *
 * The split these tests pin: `/health` answers "is something there and may I
 * talk to it", the PID file only answers "which pid do I signal".
 *
 * They also cover the second, unrelated defect: `daemon-sync` kept its own copy
 * of the old path and deleted it on restart, wiping the Python daemon's file.
 */

function startFakePythonDaemon(pid: number): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid, version: '1.28.0', sessions: 0, runtime: 'python' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.on('error', reject);
    srv.listen(0, TEST_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('daemon discovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    try { fs.unlinkSync('/tmp/ceki-daemon.pid'); } catch { /* ignore */ }
  });

  afterEach(async () => {
    for (const c of cleanups) await c();
    cleanups.length = 0;
  });

  it('finds a daemon that answers /health but has no per-port PID file', async () => {
    const fake = await startFakePythonDaemon(process.pid);
    cleanups.push(fake.close);

    // The Python daemon's own file is the legacy path — no per-port file here.
    expect(fs.existsSync(pidFileFor(fake.port))).toBe(false);

    await expect(isRunning(fake.port)).resolves.toBe(true);
  });

  it('finds a daemon on the port even when the PID file names another process', async () => {
    const fake = await startFakePythonDaemon(process.pid);
    cleanups.push(fake.close);
    // Legacy single path naming some unrelated pid, as a second daemon leaves it.
    fs.writeFileSync('/tmp/ceki-daemon.pid', '999999');

    await expect(isRunning(fake.port)).resolves.toBe(true);
  });

  it('reports not-running when nothing answers /health, even with a stale PID file', async () => {
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = http.createServer();
      srv.on('error', reject);
      srv.listen(0, TEST_HOST, () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
        srv.close(() => resolve(port));
      });
    });
    fs.writeFileSync(pidFileFor(freePort), '999999');

    await expect(isRunning(freePort)).resolves.toBe(false);
  });

  it('still reports a node daemon it started itself', async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = http.createServer();
      srv.on('error', reject);
      srv.listen(0, TEST_HOST, () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });
    const server = new DaemonServer(TEST_HOST, port);
    cleanups.push(() => server.stop());
    await server.start();

    await expect(isRunning(port)).resolves.toBe(true);
  });
});

describe('daemon-sync PID handling', () => {
  it('removes the per-port file of the process it restarted, not the legacy one', async () => {
    const { default: fsPromises } = await import('node:fs');
    const sync = await import('../src/daemon-sync.js');

    // A python daemon's legacy file must survive a node daemon sync pass.
    fsPromises.writeFileSync('/tmp/ceki-daemon.pid', '424242');
    const port = 18799;
    fsPromises.writeFileSync(pidFileFor(port), '424242');

    const info = { ok: true, pid: 424242, version: '0.0.1', sessions: 0, runtime: 'python' } as const;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(info), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );

    // probe returns a python daemon → sync must not restart it, and must not
    // delete the wrong PID file.
    const health = await sync.syncDaemonVersion({
      probe: async () => ({ ...info }),
      restart: async () => true,
      quiet: true,
    });
    vi.restoreAllMocks();

    expect(health).toBe(false); // foreign runtime → refuse
    expect(fsPromises.existsSync('/tmp/ceki-daemon.pid')).toBe(true);
    for (const f of ['/tmp/ceki-daemon.pid', pidFileFor(port)]) {
      try { fsPromises.unlinkSync(f); } catch { /* ignore */ }
    }
  });
});
