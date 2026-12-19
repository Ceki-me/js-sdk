/**
 * Client side of the daemon's local HTTP IPC.
 *
 * Lives outside cli.ts so the request/heal logic can be unit-tested: importing
 * cli.ts runs the CLI itself.
 *
 * The important part is self-healing for a session the daemon does not know.
 * A rental can exist on the relay (and bill) while the daemon's in-memory
 * registry has no entry for it: it was rented one-shot because the daemon was
 * not running at the time, its shared client was replaced, or the daemon was
 * restarted. Every command on such a session used to answer
 * `session not found` (exit 6) with no way out.
 *
 * Now the request is retried once after asking the daemon to re-attach the
 * session on its own shared socket (`POST /adopt`). Re-attaching there, not in
 * the CLI, matters: a second WebSocket under one agent token takes over relay
 * delivery and makes the other rentals stop receiving their responses, so the
 * CLI must never open its own socket while the daemon holds one.
 */
import { SessionNotFound } from './errors.js';

/** The daemon could not be reached at all (connection refused, bad reply). */
export class DaemonUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonUnavailableError';
  }
}

/** The daemon answered with an error; `code` is set when the daemon sent one. */
export class DaemonRequestError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 0, code?: string) {
    super(message);
    this.name = 'DaemonRequestError';
    this.status = status;
    this.code = code;
  }
}

/**
 * The daemon cannot serve this session (an old build without `/adopt`, or the
 * re-attach failed for a reason other than "session gone"). The caller should
 * print a warning and fall through to the one-shot path.
 */
export class DaemonDegradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonDegradeError';
  }
}

/**
 * Whether a daemon error means "this daemon build does not have the route"
 * (an older SDK loaded by the running daemon) rather than a real failure.
 */
export function isDaemonRouteMissing(e: unknown): boolean {
  return e instanceof DaemonRequestError && e.code === 'route_not_found';
}

export interface DaemonIpcOptions {
  /** Agent token used to re-attach a session the daemon does not know. */
  apiKey?: string;
  /** Daemon port override (default: CEKI_DAEMON_PORT or 18777). */
  port?: number;
}

export function daemonIpcPort(override?: number): number {
  if (override != null) return override;
  return Number.parseInt(process.env.CEKI_DAEMON_PORT ?? '18777', 10);
}

/** True when the error says the daemon has no entry for this session. */
export function isDaemonSessionNotFound(e: unknown): boolean {
  if (!(e instanceof DaemonRequestError)) return false;
  if (e.code === 'session_not_found') return true;
  return e.status === 404 && /session not found/i.test(e.message);
}

async function post(
  port: number,
  path: string,
  params: Record<string, unknown>,
  allowUnknownRouteCode = false,
): Promise<unknown | null> {
  let resp: Response;
  try {
    resp = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch (e) {
    throw new DaemonUnavailableError((e as Error)?.message ?? String(e));
  }
  let data: { ok: boolean; result?: unknown; error?: string; code?: string };
  try {
    data = await resp.json() as { ok: boolean; result?: unknown; error?: string; code?: string };
  } catch {
    throw new DaemonUnavailableError(`daemon ${path} returned a non-JSON response (${resp.status})`);
  }
  if (!data.ok) {
    // An older daemon answers an unknown route with 404 + "not found" and no
    // `code`; a session miss carries `code: 'session_not_found'`. Passing
    // `allowUnknownRouteCode` keeps the two apart for `/adopt`.
    const code = allowUnknownRouteCode && resp.status === 404 && !data.code ? 'route_not_found' : data.code;
    throw new DaemonRequestError(data.error ?? 'daemon error', resp.status, code);
  }
  return data.result ?? null;
}

/**
 * Ask the daemon to resume *sessionId* on its shared client and register it.
 *
 * Throws SessionNotFound when the relay no longer knows the rental (the only
 * honest answer left is "it is gone"), and DaemonDegradeError when the daemon
 * cannot take it back — an older build without `/adopt`, or a re-attach that
 * failed transiently.
 */
export async function adoptSession(
  sessionId: string,
  opts: DaemonIpcOptions = {},
): Promise<void> {
  const port = daemonIpcPort(opts.port);
  const apiKey = opts.apiKey ?? process.env.CEKI_AGENT_TOKEN ?? process.env.CEKI_API_KEY;
  if (!apiKey) {
    throw new DaemonDegradeError(
      `cannot re-attach session ${sessionId} to the daemon: neither CEKI_AGENT_TOKEN nor CEKI_API_KEY is set`,
    );
  }
  try {
    await post(port, '/adopt', { session_id: sessionId, api_key: apiKey }, true);
  } catch (e) {
    if (e instanceof DaemonUnavailableError) {
      throw new DaemonDegradeError(
        `daemon on port ${port} is not answering (${e.message})`,
      );
    }
    if (isDaemonSessionNotFound(e)) {
      // The relay answered the resume with not_found/expired: the rental is
      // gone for good. Say so plainly instead of looping.
      throw new SessionNotFound((e as Error).message || 'session not found');
    }
    if (e instanceof DaemonRequestError && e.status === 404) {
      // The route itself is missing (no `session_not_found` code): the daemon
      // loaded an older SDK build.
      throw new DaemonDegradeError(
        `daemon on port ${port} cannot re-attach session ${sessionId} (${e.message})`,
      );
    }
    throw new DaemonDegradeError(
      `could not re-attach session ${sessionId} to the daemon (${(e as Error)?.message ?? String(e)})`,
    );
  }
}

/**
 * Send a request to the daemon IPC. Caller MUST check the daemon is running.
 *
 * For a session-scoped request that the daemon answers with "session not
 * found", the session is re-attached once and the request retried.
 */
export async function daemonRequest(
  path: string,
  params: Record<string, unknown> = {},
  opts: DaemonIpcOptions = {},
): Promise<unknown | null> {
  const port = daemonIpcPort(opts.port);
  try {
    return await post(port, path, params, path === '/adopt');
  } catch (e) {
    if (path === '/adopt' || path === '/rent' || !isDaemonSessionNotFound(e)) throw e;
    const sid = typeof params.session_id === 'string' && params.session_id ? params.session_id : null;
    if (!sid) throw e;
    await adoptSession(sid, { ...opts, port });
    return await post(port, path, params);
  }
}
