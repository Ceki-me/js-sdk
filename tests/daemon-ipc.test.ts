/**
 * CLI side of the daemon IPC: a command on a session the daemon does not know
 * must self-heal instead of trapping the caller in `session not found`.
 *
 * The stand-in daemon below mimics the real wire shapes: a session miss is a
 * 404 with `code: 'session_not_found'`, an older build answers an unknown
 * route with a bare 404 and no code, and `/adopt` resumes the session on the
 * daemon's own socket.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import {
  daemonRequest,
  isDaemonSessionNotFound,
  DaemonRequestError,
} from '../src/daemon-ipc.js';
import { SessionNotFound } from '../src/errors.js';

interface Call {
  path: string;
  body: Record<string, unknown>;
}

interface StandIn {
  port: number;
  calls: Call[];
  close: () => Promise<void>;
}

function startDaemon(
  handler: (path: string, body: Record<string, unknown>) => { status: number; body: Record<string, unknown> },
): Promise<StandIn> {
  const calls: Call[] = [];
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        calls.push({ path: req.url ?? '', body });
        const out = handler(req.url ?? '', body);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
      });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ port, calls, close: () => new Promise<void>((r) => srv.close(() => r())) });
    });
  });
}

const SESSION_MISS = { status: 404, body: { ok: false, error: 'session not found', code: 'session_not_found' } };

describe('daemonRequest self-heal', () => {
  let d: StandIn | null = null;

  afterEach(async () => {
    if (d) await d.close();
    d = null;
  });

  it('re-attaches an unknown session once and retries the request', async () => {
    let known = false;
    d = await startDaemon((p, body) => {
      if (p === '/adopt') {
        if (body.session_id === 'sess-live') {
          known = true;
          return { status: 200, body: { ok: true, result: { session_id: 'sess-live', adopted: true, schedule_id: 42 } } };
        }
        return SESSION_MISS;
      }
      if (p === '/navigate') {
        return known && body.session_id === 'sess-live'
          ? { status: 200, body: { ok: true, result: { url: 'https://example.test', nodes: [] } } }
          : SESSION_MISS;
      }
      return { status: 404, body: { ok: false, error: 'not found' } };
    });

    const res = await daemonRequest('/navigate', { session_id: 'sess-live', url: 'https://example.test' },
      { port: d.port, apiKey: 'ag_test' });

    expect(res).toEqual({ url: 'https://example.test', nodes: [] });
    expect(d.calls.map((c) => c.path)).toEqual(['/navigate', '/adopt', '/navigate']);
    expect(d.calls[1].body).toEqual({ session_id: 'sess-live', api_key: 'ag_test' });
  });

  it('reports SessionNotFound when the relay no longer knows the rental', async () => {
    d = await startDaemon((p) => {
      if (p === '/adopt') return SESSION_MISS;
      return SESSION_MISS;
    });

    await expect(
      daemonRequest('/stop', { session_id: 'sess-gone' }, { port: d.port, apiKey: 'ag_test' }),
    ).rejects.toBeInstanceOf(SessionNotFound);
    // One heal attempt, no retry of the original request.
    expect(d.calls.map((c) => c.path)).toEqual(['/stop', '/adopt']);
  });

  it('tells an older daemon without /adopt (bare 404) from a real miss', async () => {
    d = await startDaemon((p) => {
      if (p === '/adopt') return { status: 404, body: { ok: false, error: 'not found' } };
      return SESSION_MISS;
    });

    const err = await daemonRequest('/stop', { session_id: 'sess-live' }, { port: d.port, apiKey: 'ag_test' })
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('DaemonDegradeError');
    expect((err as Error).message).toMatch(/cannot re-attach/);
  });

  it('does not try to heal a non-session error', async () => {
    d = await startDaemon(() => ({ status: 500, body: { ok: false, error: 'boom' } }));

    const err = await daemonRequest('/navigate', { session_id: 'sess-1' }, { port: d.port, apiKey: 'ag_test' })
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(DaemonRequestError);
    expect(isDaemonSessionNotFound(err)).toBe(false);
    expect(d.calls.map((c) => c.path)).toEqual(['/navigate']);
  });
});

describe('CLI command on a session the daemon forgot', () => {
  const CLI_PATH = path.resolve(__dirname, '../dist/cli.js');

  function run(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      execFile('node', [CLI_PATH, ...args], {
        env: { ...process.env, ...env },
        timeout: 5000,
      }, (error, stdout, stderr) => {
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        });
      });
    });
  }

  it('stop heals the session via /adopt and exits 0 instead of 6', async () => {
    let known = false;
    const daemon = await startDaemon((p, body) => {
      if (p === '/health') {
        return { status: 200, body: { ok: true, pid: process.pid, version: '0.0.0-test', sessions: 0, runtime: 'node' } };
      }
      if (p === '/adopt' && body.session_id === '23303') {
        known = true;
        return { status: 200, body: { ok: true, result: { session_id: '23303', adopted: true, schedule_id: 58164 } } };
      }
      if (p === '/stop' && known) {
        return { status: 200, body: { ok: true, result: null } };
      }
      return SESSION_MISS;
    });
    try {
      const r = await run(['stop', '23303'], {
        CEKI_DAEMON_PORT: String(daemon.port),
        CEKI_AGENT_TOKEN: 'ag_test',
        CEKI_API_URL: 'https://api.ceki.me',
        CEKI_HOME: '/tmp/ceki-test-home',
        CEKI_AUTOUPDATER_DISABLE: '1',
      });
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ ok: true });
      expect(daemon.calls.filter((c) => c.path === '/adopt')).toHaveLength(1);
      expect(daemon.calls.filter((c) => c.path === '/stop')).toHaveLength(2);
    } finally {
      await daemon.close();
    }
  });

  it('a session the relay has reaped exits 3 (session_not_found), not 6', async () => {
    const daemon = await startDaemon((p) => {
      if (p === '/health') {
        return { status: 200, body: { ok: true, pid: process.pid, version: '0.0.0-test', sessions: 0, runtime: 'node' } };
      }
      return SESSION_MISS;
    });
    try {
      const r = await run(['stop', '99999'], {
        CEKI_DAEMON_PORT: String(daemon.port),
        CEKI_AGENT_TOKEN: 'ag_test',
        CEKI_API_URL: 'https://api.ceki.me',
        CEKI_HOME: '/tmp/ceki-test-home',
        CEKI_AUTOUPDATER_DISABLE: '1',
        // one-shot must not run in this test; if it does it will fail to
        // reach the relay quickly and the exit code would not be 3.
        CEKI_RELAY_URL: 'ws://127.0.0.1:1/ws/agent',
      });
      expect(r.code).toBe(3);
      expect(r.stderr).toContain('session_not_found');
    } finally {
      await daemon.close();
    }
  });
});
