/**
 * Contour isolation: prod and dev SDKs on one host.
 *
 * - `CEKI_HOME` relocates all SDK state (~/.ceki by default) so two contours
 *   do not share sessions/registry/logs;
 * - a daemon reports the contour it serves in `/health` (`api_url`) and a CLI
 *   configured for another contour must not treat it as "our" daemon;
 * - the autoupdater unit name is derived from CEKI_HOME so dev never fights
 *   the prod unit.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import { cekiHome } from '../src/state.js';
import { isRunning, sameContour, DaemonServer } from '../src/daemon.js';
import { unitNameFor, UNIT_NAME } from '../src/autoupdater.js';
import * as os from 'node:os';
import * as path from 'node:path';

const saved: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(saved)) delete saved[k];
});

/** Stand up a fake daemon /health on an ephemeral port. */
function fakeDaemon(health: Record<string, unknown>): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid: process.pid, version: '1.29.0', sessions: 0, runtime: 'node', ...health }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ port, close: () => new Promise<void>((r) => srv.close(() => r())) });
    });
  });
}

describe('CEKI_HOME', () => {
  it('defaults to ~/.ceki', () => {
    setEnv('CEKI_HOME', undefined);
    expect(cekiHome()).toBe(path.join(os.homedir(), '.ceki'));
  });

  it('relocates the state dir when set', () => {
    setEnv('CEKI_HOME', '/tmp/ceki-dev-home');
    expect(cekiHome()).toBe('/tmp/ceki-dev-home');
  });
});

describe('contour check (api_url)', () => {
  it('treats a daemon of the same contour as ours', async () => {
    setEnv('CEKI_API_URL', undefined);
    setEnv('CEKI_HOME', undefined);
    const d = await fakeDaemon({ api_url: 'https://api.ceki.me' });
    try {
      await expect(isRunning(d.port)).resolves.toBe(true);
    } finally {
      await d.close();
    }
  });

  it('ignores a daemon that serves another contour (prod vs dev)', async () => {
    setEnv('CEKI_API_URL', 'https://dev-api.example.test');
    setEnv('CEKI_HOME', '/tmp/ceki-dev-home');
    const d = await fakeDaemon({ api_url: 'https://api.ceki.me' });
    try {
      await expect(isRunning(d.port)).resolves.toBe(false);
      expect(sameContour({ ok: true, api_url: 'https://api.ceki.me' })).toBe(false);
    } finally {
      await d.close();
    }
  });

  it('accepts daemons that do not report api_url (pre-field builds)', () => {
    setEnv('CEKI_API_URL', 'https://dev-api.example.test');
    expect(sameContour({ ok: true })).toBe(true);
    expect(sameContour({ ok: true, api_url: '' })).toBe(true);
  });

  it('a node daemon includes api_url in /health', async () => {
    setEnv('CEKI_API_URL', 'https://api.ceki.me');
    const port = await new Promise<number>((resolve, reject) => {
      const srv = http.createServer();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });
    const server = new DaemonServer('127.0.0.1', port);
    await server.start();
    try {
      const body = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { api_url?: string };
      expect(body.api_url).toBe('https://api.ceki.me');
    } finally {
      await server.stop();
    }
  });
});

describe('autoupdater unit per contour', () => {
  it('uses the base unit name for the default ~/.ceki', () => {
    setEnv('CEKI_HOME', undefined);
    expect(unitNameFor(path.join(os.homedir(), '.ceki'))).toBe(UNIT_NAME);
  });

  it('derives a stable per-home unit for a non-default CEKI_HOME', () => {
    const a = unitNameFor('/tmp/ceki-dev-home');
    const b = unitNameFor('/tmp/ceki-dev-home');
    expect(a).toBe(b);
    expect(a).not.toBe(UNIT_NAME);
    expect(a).toMatch(/^ceki-autoupdater-[0-9a-f]{8}\.service$/);
    expect(unitNameFor('/tmp/ceki-other')).not.toBe(a);
  });
});
