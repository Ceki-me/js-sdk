/**
 * Keep a running daemon in step with the SDK version installed on disk.
 *
 * A daemon is a long-lived process holding the modules it imported at start,
 * so `npm i -g @ceki/sdk` does not affect it. Without this, the freshly
 * installed CLI drives a daemon built from older sources: `--no-content`
 * navigation comes back in the old shape, and a route that gained a return
 * value answers `null`. The mismatch is invisible — everything "works".
 *
 * Lives outside cli.ts so it can be unit-tested: importing cli.ts runs the CLI
 * itself (it ends in `main().catch(... process.exit)`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { checkHealth, daemonVersion, daemonPort, pidFileFor, sameContour } from './daemon.js';
import type { DaemonHealth } from './daemon.js';

/** Version of the SDK that is *on disk* right now — what a restart would load. */
export function onDiskVersion(): string {
  const pkgPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname), '..', 'package.json',
  );
  try {
    return String(
      (JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string }).version ?? 'unknown',
    );
  } catch {
    return 'unknown';
  }
}

/**
 * Restart a daemon whose loaded SDK version differs from the one on disk.
 *
 * Browsers held by the daemon end their sessions on restart, so an in-flight
 * rental is never killed silently: if the daemon holds sessions (or cannot
 * prove it holds none) the caller gets a warning and keeps the stale daemon.
 *
 * Returns true when the daemon is (now) on the on-disk version, or when there
 * was nothing to do.
 */
export async function syncDaemonVersion(opts: {
  quiet?: boolean;
  /** Test seam: how the running daemon's health is read. */
  probe?: () => Promise<DaemonHealth | null>;
  /** Test seam: how the daemon gets restarted. */
  restart?: () => Promise<boolean>;
} = {}): Promise<boolean> {
  // Escape hatch for callers that manage the daemon themselves.
  if (process.env.CEKI_DAEMON_NO_AUTOUPDATE === '1') return true;

  const probe = opts.probe ?? checkHealth;
  const restart = opts.restart ?? (() => restartDaemon({ quiet: opts.quiet }));

  const health = await probe();
  if (!health?.ok) return false;  // not running — nothing to sync
  // A daemon of another contour on this port is not ours to sync.
  if (!sameContour(health)) return false;

  const running = daemonVersion(health);
  const wanted = onDiskVersion();

  if (running === wanted && running !== null) return true;

  // Both SDKs serve the same port with the same /health shape. Restarting a
  // daemon written in the other language would swap the implementation under
  // the operator's feet — same port, different program, and the way back is
  // the other SDK. Leave it to its owner.
  //
  // A missing `runtime` is NOT "ours by default": daemons predating this field
  // answer without it, and guessing wrong restarts a python daemon as a node
  // one. Cannot prove ownership → do not touch it; `ceki daemon restart` still
  // works when an operator means it explicitly.
  if (health.runtime !== 'node') {
    if (!opts.quiet) {
      const who = health.runtime ? `the ${health.runtime} SDK` : 'another SDK';
      process.stderr.write(
        `daemon is running ${running ?? 'an unknown build'} from ${who} — ` +
        'not restarting it from the node CLI. Run `ceki daemon restart` if you mean it.\n',
      );
    }
    return false;
  }

  // A daemon that reports no session count cannot prove it is idle, and
  // restarting would end somebody's rental. Refuse before touching anything.
  if (typeof health.sessions !== 'number' || health.sessions > 0) {
    if (!opts.quiet) {
      process.stderr.write(
        `daemon is running ${running ?? 'an older build'} but ${wanted} is installed, ` +
        'and it holds live sessions — not restarting. ' +
        'Run `ceki daemon restart` when they finish.\n',
      );
    }
    return false;
  }

  if (!opts.quiet) {
    process.stderr.write(
      `daemon is running ${running ?? 'an older build'} but ${wanted} is installed — restarting it\n`,
    );
  }

  const restarted = await restart();
  if (!restarted && !opts.quiet) {
    process.stderr.write('daemon restart failed; continuing on the running build\n');
  }
  return restarted;
}

/**
 * Reconstruct the environment a running daemon was started with.
 *
 * This is the whole reason a restart cannot simply re-run `ceki daemon start`
 * in the caller's shell: the daemon's identity — its agent token, rent
 * schedules, filters — lives in its environment, and the caller is a different
 * agent with a different token. Inheriting the caller's env silently re-homes
 * the daemon onto another account: it keeps answering on the same port while
 * billing (and acting as) the wrong agent. Observed for real when restarting
 * a peer agent's daemon from a shell.
 *
 * Returns null when the environment cannot be read (other user's process,
 * /proc unavailable, non-Linux) — the caller then leaves the daemon alone
 * rather than restart it with the wrong identity.
 */
export function captureDaemonEnv(pid: number): NodeJS.ProcessEnv | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf-8');
  } catch {
    return null;
  }
  const env: NodeJS.ProcessEnv = {};
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    env[key] = entry.slice(eq + 1);
  }
  if (!env.PATH) return null;  // unreadable/incomplete — do not risk it

  // cwd: the working directory the daemon resolved its config against.
  try {
    env.PWD = fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    delete env.PWD;
  }
  return env;
}

/** Stop the daemon (if any) and start the on-disk build. */
export async function restartDaemon(opts: { quiet?: boolean } = {}): Promise<boolean> {
  const health = await checkHealth();
  if (health?.ok === true && !sameContour(health)) {
    if (!opts.quiet) {
      process.stderr.write(
        'the daemon on this port belongs to another contour (api_url mismatch) — not restarting it\n',
      );
    }
    return false;
  }
  const pid = health?.pid;

  // Read the old daemon's identity BEFORE signalling it. Reading it after the
  // kill was a real bug: by then the process was gone, /proc/<pid>/environ
  // with it, and the replacement came up under the caller's environment —
  // same port, different agent account.
  const inherited = pid ? captureDaemonEnv(pid) : null;
  if (pid && !inherited) {
    if (!opts.quiet) {
      process.stderr.write(
        'cannot read the running daemon\'s environment — refusing to restart it ' +
        'under this shell\'s identity (that would switch it to the wrong agent ' +
        'account). Stop it yourself if a restart is intended.\n',
      );
    }
    return false;
  }

  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const shutdown = Date.now() + 5000;
    while (Date.now() < shutdown) {
      if (!(await checkHealth())) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Graceful shutdown hangs when WS connections never close (seen on a
    // 3-day-old daemon with dangling sockets), so bound the wait and escalate.
    if (await checkHealth()) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // Only this daemon's own pointer. The legacy single path may belong to the
  // Python daemon on the same host, and deleting it there loses its pid.
  try { fs.rmSync(pidFileFor(daemonPort()), { force: true }); } catch { /* ignore */ }

  const child = inherited
    ? spawn(process.argv[0], [process.argv[1], 'daemon', 'start'], {
        detached: true, stdio: 'ignore', env: inherited, cwd: inherited.PWD,
      })
    : spawn(process.argv[0], [process.argv[1], 'daemon', 'start'], {
        detached: true, stdio: 'ignore',
      });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const h = await checkHealth();
    if (h?.ok) return daemonVersion(h) === onDiskVersion() || daemonVersion(h) === null;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
