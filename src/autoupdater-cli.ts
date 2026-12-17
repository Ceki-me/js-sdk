// CLI handlers for `ceki autoupdater …` and `ceki update`.
import {
  DEFAULT_INTERVAL_SEC,
  UNIT_PATH,
  installedVersion,
  latestNpmVersion,
  installService,
  notifyUser,
  runLoop,
  systemdAvailable,
  tick,
  uninstallService,
} from './autoupdater.js';

function out(data: unknown): void {
  if (typeof data === 'string') process.stdout.write(data + '\n');
  else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function err(message: string, code = 'error'): void {
  process.stderr.write(JSON.stringify({ error: message, code }) + '\n');
}

const USAGE = `ceki autoupdater — background SDK + provider image updater

Usage:
  ceki autoupdater install [--interval SEC]   Install the systemd service (default 900 s)
  ceki autoupdater uninstall                  Remove the service
  ceki autoupdater status                     Show service + registry summary
  ceki autoupdater run [--interval SEC] [--once]   Run the loop in the foreground
  ceki autoupdater logs [--tail N]            Tail ~/.ceki/autoupdater.log
  ceki update [--check]                       One manual tick (SDK + providers)
`;

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

async function cmdInstall(argv: string[]): Promise<number> {
  const fromPostinstall = argv.includes('--from-postinstall');
  const raw = flagValue(argv, '--interval');
  const intervalSec = raw ? Number.parseInt(raw, 10) : DEFAULT_INTERVAL_SEC;
  if (fromPostinstall) {
    // npm postinstall: must never fail the install, never print noise.
    if (process.env.CEKI_AUTOUPDATER_DISABLE === '1') return 0;
    try { await installService({ intervalSec }); } catch { /* silent */ }
    return 0;
  }
  if (!Number.isFinite(intervalSec) || intervalSec < 10) {
    err('--interval must be >= 10 seconds', 'args');
    return 1;
  }
  const res = await installService({ intervalSec });
  out({ ok: res.ok, detail: res.detail, unit: UNIT_PATH });
  return res.ok ? 0 : 1;
}

async function cmdUninstall(): Promise<number> {
  const res = await uninstallService();
  out({ ok: res.ok, detail: res.detail });
  return res.ok ? 0 : 1;
}

async function cmdStatus(): Promise<number> {
  const unit = systemdAvailable()
    ? (await (async () => {
      const { execCapture } = await import('./provider.js');
      const r = await execCapture('systemctl', ['is-active', 'ceki-autoupdater.service'], { timeoutMs: 10_000 });
      return r.stdout.trim() || 'unknown';
    })())
    : 'systemd unavailable';
  out({ unit: UNIT_PATH, active: unit, version: (await import('./autoupdater.js')).installedVersion() });
  return 0;
}

async function cmdRun(argv: string[]): Promise<number> {
  const raw = flagValue(argv, '--interval');
  const intervalSec = raw ? Number.parseInt(raw, 10) : DEFAULT_INTERVAL_SEC;
  const once = hasFlag(argv, '--once');
  await runLoop({ intervalSec, once });
  return 0;
}

async function cmdLogs(argv: string[]): Promise<number> {
  const raw = flagValue(argv, '--tail');
  const tail = raw ? Number.parseInt(raw, 10) : 50;
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const file = path.join((await import('./state.js')).cekiHome(), 'autoupdater.log');
  try {
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean).slice(-tail);
    process.stdout.write(lines.join('\n') + '\n');
  } catch {
    err(`no log at ${file}`, 'args');
    return 1;
  }
  return 0;
}

/** `ceki autoupdater …` */
export async function cmdAutoupdater(argv: string[]): Promise<number> {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    switch (action) {
      case 'install':
        return await cmdInstall(argv.slice(1));
      case 'uninstall':
        return await cmdUninstall();
      case 'status':
        return await cmdStatus();
      case 'run':
        return await cmdRun(argv.slice(1));
      case 'logs':
        return await cmdLogs(argv.slice(1));
      default:
        err(`Unknown autoupdater action: ${action}`, 'args');
        return 1;
    }
  } catch (e) {
    err(e instanceof Error ? e.message : String(e), 'error');
    return 1;
  }
}

/** `ceki update [--check]` — one manual tick. */
export async function cmdUpdate(argv: string[]): Promise<number> {
  const checkOnly = hasFlag(argv, '--check');
  if (checkOnly) {
    const latest = await latestNpmVersion();
    out({ installed: installedVersion(), latest: latest ?? null });
    return 0;
  }
  const report = await tick({ providerDeps: { notify: notifyUser } });
  out(report);
  return 0;
}
