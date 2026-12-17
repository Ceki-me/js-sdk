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

describe('QA findings: contour guards in stop, unit env, own-CLI restart', () => {
  it('unit content carries the contour env (port, API, relay)', async () => {
    setEnv('CEKI_HOME', '/tmp/ceki-dev-home');
    setEnv('CEKI_DAEMON_PORT', '18778');
    setEnv('CEKI_API_URL', 'https://dev-api.example.test');
    setEnv('CEKI_RELAY_URL', 'wss://dev-relay.example.test/ws/agent');
    const { unitContent } = await import('../src/autoupdater.js');
    const content = unitContent('/usr/bin/node', '/x/cli.js', 900, '/tmp/ceki-dev-home');
    expect(content).toContain('Environment=CEKI_HOME=/tmp/ceki-dev-home');
    expect(content).toContain('Environment=CEKI_DAEMON_PORT=18778');
    expect(content).toContain('Environment=CEKI_API_URL=https://dev-api.example.test');
    expect(content).toContain('Environment=CEKI_RELAY_URL=wss://dev-relay.example.test/ws/agent');
  });

  it('daemonSessionCount ignores a daemon of another contour', async () => {
    setEnv('CEKI_API_URL', 'https://dev-api.example.test');
    const fetcher = (async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, sessions: 1, api_url: 'https://api.ceki.me' }),
    })) as never;
    const { daemonSessionCount } = await import('../src/autoupdater.js');
    expect(await daemonSessionCount(fetcher)).toBeNull();
  });

  it('restartSdkDaemon restarts via this CLI (node + script), never bare ceki', async () => {
    const { restartSdkDaemon } = await import('../src/autoupdater.js');
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const runner = (async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: '', stderr: '' };
    }) as never;
    await restartSdkDaemon(runner);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(process.execPath);
    expect(calls[0].args).toEqual([process.argv[1], 'daemon', 'restart']);
  });
});

describe('QA finding 3: js daemon stop refuses a foreign-contour daemon', () => {
  it('does not signal a daemon that serves another contour', async () => {
    const { execFile, spawn } = await import('node:child_process');
    const cli = path.resolve(__dirname, '../dist/cli.js');
    // Stand-in for the daemon process: a separate child, so a regression here
    // kills the child and not the vitest worker running the test.
    const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    // Fake daemon claiming the PROD contour while this CLI is configured dev.
    const d = await fakeDaemon({ api_url: 'https://api.ceki.me', pid: holder.pid });
    try {
      const res = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        execFile('node', [cli, 'daemon', 'stop'], {
          env: {
            ...process.env,
            CEKI_DAEMON_PORT: String(d.port),
            CEKI_API_URL: 'https://dev-api.example.test',
            CEKI_HOME: '/tmp/ceki-dev-home',
            CEKI_AUTOUPDATER_DISABLE: '1',
          },
          timeout: 5000,
        }, (err, _stdout, stderr) => {
          resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stderr: String(stderr) });
        });
      });
      expect(res.code).toBe(6);
      expect(res.stderr).toContain('another contour');
      // still answering — not killed
      const h = await fetch(`http://127.0.0.1:${d.port}/health`);
      expect(h.ok).toBe(true);
      expect(holder.exitCode).toBeNull();
    } finally {
      await d.close();
      holder.kill('SIGKILL');
    }
  });
});
