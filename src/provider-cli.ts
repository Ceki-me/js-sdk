// CLI handlers for `ceki provider …` subcommands.
import {
  PROVIDER_HELP,
  ProviderError,
  containerRunning,
  downProvider,
  findProvider,
  loadRegistry,
  providerLogs,
  runProvider,
  type ProviderRunOptions,
} from './provider.js';

function out(data: unknown): void {
  if (typeof data === 'string') process.stdout.write(data + '\n');
  else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function err(message: string, code = 'error'): void {
  process.stderr.write(JSON.stringify({ error: message, code }) + '\n');
}

interface Parsed {
  positional: string[];
  flags: Record<string, string | string[] | boolean>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | string[] | boolean> = {};
  const boolFlags = new Set([
    'app', 'daemon', 'persist', 'verbose', 'json', 'help',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      if (eq >= 0) {
        const v = a.slice(eq + 1);
        pushFlag(flags, name, v);
        continue;
      }
      if (boolFlags.has(name)) {
        const next = argv[i + 1];
        if (next === 'true' || next === 'false') { flags[name] = next === 'true'; i++; }
        else flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[name] = true;
      } else {
        pushFlag(flags, name, next);
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function pushFlag(flags: Record<string, string | string[] | boolean>, name: string, value: string): void {
  const cur = flags[name];
  if (cur === undefined) flags[name] = value;
  else if (Array.isArray(cur)) cur.push(value);
  else flags[name] = [cur as string, value];
}

function flagStr(p: Parsed, key: string): string | undefined {
  const v = p.flags[key];
  if (v === undefined || v === true || v === false) return undefined;
  if (Array.isArray(v)) return v[v.length - 1];
  return v;
}

function flagInt(p: Parsed, key: string): number | undefined {
  const v = flagStr(p, key);
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new ProviderError(`--${key} must be an integer, got: ${JSON.stringify(v)}`, 'args');
  return n;
}

function flagList(p: Parsed, key: string): string[] {
  const v = p.flags[key];
  if (v === undefined || v === true || v === false) return [];
  if (Array.isArray(v)) return v;
  return [v];
}

function flagBool(p: Parsed, key: string): boolean {
  const v = p.flags[key];
  return v === true || v === 'true';
}

/** Parse repeatable `--env KEY=VALUE` into a record. */
function parseEnvFlags(list: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const item of list) {
    const eq = item.indexOf('=');
    if (eq <= 0) throw new ProviderError(`--env expects KEY=VALUE, got: ${JSON.stringify(item)}`, 'args');
    env[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return env;
}

/** Translate `provider run` CLI flags into run options (daemon is the default). */
export function parseProviderRunArgs(argv: string[]): ProviderRunOptions {
  const p = parseArgs(argv);
  return {
    token: flagStr(p, 'token'),
    name: flagStr(p, 'name'),
    image: flagStr(p, 'image'),
    source: flagStr(p, 'source') as ProviderRunOptions['source'],
    buildDir: flagStr(p, 'build-dir'),
    envFile: flagStr(p, 'env-file'),
    env: parseEnvFlags(flagList(p, 'env')),
    proxy: flagStr(p, 'proxy'),
    proxyBypass: flagStr(p, 'proxy-bypass'),
    daemon: !flagBool(p, 'app'),
    maxSessions: flagInt(p, 'max-sessions'),
    daemonPort: flagInt(p, 'daemon-port'),
    cdpStart: flagInt(p, 'cdp-start'),
    displayStart: flagInt(p, 'display-start'),
    persist: flagBool(p, 'persist'),
    storageKey: flagStr(p, 'storage-key'),
    viewport: flagStr(p, 'viewport'),
    relayUrl: flagStr(p, 'relay-url'),
    apiUrl: flagStr(p, 'api-url'),
    verbose: flagBool(p, 'verbose'),
  };
}

async function cmdProviderRun(argv: string[]): Promise<number> {
  const opts = parseProviderRunArgs(argv);
  const spec = await runProvider(opts);
  // Never print the token back.
  const { token: _token, ...safe } = spec;
  out(safe);
  return 0;
}

async function cmdProviderLs(argv: string[]): Promise<number> {
  const p = parseArgs(argv);
  const asJson = flagBool(p, 'json');
  const raw = loadRegistry();
  const rows = await Promise.all(raw.map(async (s) => ({
    name: s.name,
    container: s.container,
    schedule: s.schedule ?? null,
    image: s.image,
    runImage: s.runImage,
    source: s.source,
    running: await containerRunning(s.container),
    daemon: s.daemon,
    envFile: s.envFile ?? null,
    hasToken: Boolean(s.token),
    createdAt: s.createdAt,
  })));
  if (asJson) out(rows);
  else {
    if (rows.length === 0) process.stdout.write('No providers.\n');
    else {
      const head = 'NAME'.padEnd(16) + 'SCHEDULE'.padEnd(10) + 'RUNNING'.padEnd(9) + 'IMAGE'.padEnd(44) + 'CONTAINER';
      process.stdout.write(head + '\n');
      for (const r of rows) {
        process.stdout.write(
          String(r.name).padEnd(16) + String(r.schedule ?? '—').padEnd(10) + (r.running ? 'yes' : 'no').padEnd(9) +
          String(r.runImage).padEnd(44) + r.container + '\n',
        );
      }
    }
  }
  return 0;
}

async function cmdProviderDown(argv: string[]): Promise<number> {
  const p = parseArgs(argv);
  // `--all` is parsed into flags, not positional — checking the flag first is
  // what makes `ceki provider down --all` work at all (it used to fall into
  // the usage branch because `positional[0]` is undefined).
  if (flagBool(p, 'all') || p.positional[0] === '--all') {
    const list = loadRegistry();
    for (const s of list) await downProvider(s.name);
    out({ ok: true, stopped: list.map((s) => s.name) });
    return 0;
  }
  const name = p.positional[0];
  if (!name) {
    err('Usage: ceki provider down <name|--all>', 'args');
    return 1;
  }
  const res = await downProvider(name);
  out(res);
  return res.ok ? 0 : 1;
}

async function cmdProviderLogs(argv: string[]): Promise<number> {
  const p = parseArgs(argv);
  const name = p.positional[0];
  if (!name) { err('Usage: ceki provider logs <name> [--tail N]', 'args'); return 1; }
  const tail = flagInt(p, 'tail') ?? 200;
  const text = await providerLogs(name, tail);
  process.stdout.write(text);
  return 0;
}

async function cmdProviderRm(argv: string[]): Promise<number> {
  const p = parseArgs(argv);
  const name = p.positional[0];
  if (!name) { err('Usage: ceki provider rm <name>', 'args'); return 1; }
  if (findProvider(name)) await downProvider(name); // docker rm -f
  const res = await downProvider(name);
  out(res);
  return 0;
}

export async function cmdProvider(argv: string[]): Promise<number> {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(PROVIDER_HELP);
    return 0;
  }
  try {
    switch (action) {
      case 'run':
        return await cmdProviderRun(argv.slice(1));
      case 'ls':
        return await cmdProviderLs(argv.slice(1));
      case 'down':
        return await cmdProviderDown(argv.slice(1));
      case 'logs':
        return await cmdProviderLogs(argv.slice(1));
      case 'rm':
        return await cmdProviderRm(argv.slice(1));
      default:
        err(`Unknown provider action: ${action}`, 'args');
        return 1;
    }
  } catch (e) {
    if (e instanceof ProviderError) {
      err(e.message, e.code);
      return 1;
    }
    err(e instanceof Error ? e.message : String(e), 'error');
    return 1;
  }
}
