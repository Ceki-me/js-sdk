import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { DaemonServer } from '../src/daemon.js';

const TEST_HOST = '127.0.0.1';

/**
 * RED — the daemon pid file is a single fixed path with no port in it.
 *
 * Two daemons can be up at once: one on the canonical 18777 and one started
 * with `CEKI_DAEMON_PORT` set. Both wrote `/tmp/ceki-daemon.pid`, so the file
 * ended up naming one process while the other served every request.
 * `ceki daemon stop` probes /health on the port (correctly deciding the daemon
 * *is* running) and then SIGTERMs the pid from the file — i.e. the wrong
 * process, leaving the live one and all of its rentals untouched.
 *
 * The contract these tests pin: whatever port a daemon binds, its pid file
 * names *that* process, and stopping one daemon never disturbs another.
 */

function pidFileFor(port: number): string {
  return `/tmp/ceki-daemon-${port}.pid`;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.on('error', reject);
    srv.listen(0, TEST_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('daemon PID file per port', () => {
  let p1: number;
  let p2: number;
  const servers: DaemonServer[] = [];

  beforeEach(async () => {
    p1 = await freePort();
    p2 = await freePort();
    for (const f of [pidFileFor(p1), pidFileFor(p2), '/tmp/ceki-daemon.pid']) {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  });

  afterEach(async () => {
    for (const s of servers) {
      try { await s.stop(); } catch { /* ignore */ }
    }
    servers.length = 0;
  });

  it('writes the pid file under its own port', async () => {
    const server = new DaemonServer(TEST_HOST, p1);
    servers.push(server);
    await server.start();

    const pidContent = fs.readFileSync(pidFileFor(p1), 'utf-8').trim();
    expect(Number.parseInt(pidContent, 10)).toBeGreaterThan(0);
  });

  it('two daemons on different ports do not overwrite each other', async () => {
    const a = new DaemonServer(TEST_HOST, p1);
    const b = new DaemonServer(TEST_HOST, p2);
    servers.push(a, b);
    await a.start();
    await b.start();

    // Each daemon's file names its own live process — a stale single-path
    // file would leave one of these pointing at the other process.
    const pidA = Number.parseInt(fs.readFileSync(pidFileFor(p1), 'utf-8').trim(), 10);
    const pidB = Number.parseInt(fs.readFileSync(pidFileFor(p2), 'utf-8').trim(), 10);
    expect(pidA).toBe(process.pid);
    expect(pidB).toBe(process.pid);
    expect(fs.existsSync(pidFileFor(p1))).toBe(true);
    expect(fs.existsSync(pidFileFor(p2))).toBe(true);
  });

  it('stopping one daemon leaves the other pid file alone', async () => {
    const a = new DaemonServer(TEST_HOST, p1);
    const b = new DaemonServer(TEST_HOST, p2);
    servers.push(b);
    await a.start();
    await b.start();

    await a.stop();

    expect(fs.existsSync(pidFileFor(p1))).toBe(false);
    expect(fs.existsSync(pidFileFor(p2))).toBe(true);
  });

  it('start still refuses a second daemon on the same port', async () => {
    const a = new DaemonServer(TEST_HOST, p1);
    servers.push(a);
    await a.start();

    const b = new DaemonServer(TEST_HOST, p1);
    await expect(b.start()).rejects.toThrow(/already running/i);
  });
});
