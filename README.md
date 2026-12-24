# @ceki/sdk

> **Using Playwright / Puppeteer / Selenium?** Ceki speaks the same CDP protocol — [see migration guide](#playwright--puppeteer--selenium-compatibility)

TypeScript/Node.js SDK for [browser.ceki.me](https://browser.ceki.me) — rent real browsers from real people for AI agent automation.

## Install

```bash
npm install @ceki/sdk
```

For the CLI (global):

```bash
npm install -g @ceki/sdk
```

## Quickstart

```typescript
import { connect } from '@ceki/sdk';

const client = await connect(process.env.CEKI_API_KEY!);
const options = await client.search({ geo: 'US', language: 'en' });
const browser = await client.rent(options[0].schedule_id);

await browser.navigate('https://example.com');
const snap = await browser.snapshot();
// snap.screenshot — base64 PNG, snap.chat — new messages

await browser.close();
await client.close();
```

## Playwright / Puppeteer / Selenium Compatibility

Ceki speaks raw **CDP (Chrome DevTools Protocol)** — the same protocol Playwright and Puppeteer use internally. Most automation scripts port with just an import and connection change.

### Why Ceki instead of your current stack?

| Feature | Playwright | Puppeteer | Selenium | **Ceki** |
|---|---|---|---|---|
| Real residential IPs | ❌ | ❌ | ❌ | ✅ |
| Human behavioral mimicry | ❌ | ❌ | ❌ | ✅ |
| Captcha solving via chat | ❌ | ❌ | ❌ | ✅ |
| Raw CDP access | ✅ | ✅ | Partial | ✅ native |
| MCP-native | ❌ | ❌ | ❌ | ✅ |
| Real human browser provider | ❌ | ❌ | ❌ | ✅ |
| Zero bot detection risk | ❌ | ❌ | ❌ | ✅ |

### Per-framework migration

- **Playwright** — `page.context.newCDPSession(page)` → `client.rent()`, then replace `cdpSession.send('DOM.getDocument')` with `browser.send({ method: 'DOM.getDocument' })`. Navigation, clicking, typing, and DOM queries work identically.
- **Puppeteer** — `page._client().send('DOM.getDocument')` → `browser.send({ method: 'DOM.getDocument' })`. Same CDP method names and params.
- **Selenium** — `driver.execute_cdp_cmd('DOM.getDocument', {})` → `browser.send({ method: 'DOM.getDocument' })`. Same method names, same parameter shapes.
- **MCP** — Ceki is MCP-native. Connect it as an MCP server (`npx -p @ceki/sdk ceki mcp`), and any MCP client (Claude Code, Cline, Cursor) gets browser tools — navigate, click, type, screenshot, captcha chat — without writing a single line of CDP code.

### Migration example: Playwright → Ceki

<table>
<tr><th>Playwright (raw CDP)</th><th>Ceki</th></tr>
<tr><td>

```typescript
const browser = await pw.chromium.launch();
const page = await browser.newPage();
const cdp = await page.context()
  .newCDPSession(page);
await cdp.send('Page.navigate',
  { url: 'https://x.com' });
await page.click('text=Log in');
const { data } = await cdp.send(
  'Page.captureScreenshot');
await browser.close();
```

</td><td>

```typescript
const client = await connect(API_KEY);
const br = await client.rent(sid);
await br.send({
  method: 'Page.navigate',
  params: { url: 'https://x.com' },
});
await br.click(320, 480);
const snap = await br.screenshot();
await br.close();
await client.close();
```

</td></tr>
</table>

The `browser.send({ method, params })` method mirrors Playwright's `CDPSession.send()` — same CDP method names, same parameter shapes. Only the connection setup changes.

### Known Differences

Ceki's CDP-over-WSS relay is not a direct local CDP pipe — a few differences to keep in mind when migrating from Playwright / Puppeteer / Selenium:

- **No CSS selectors on interaction methods** — `click`, `type`, and `scroll` take viewport coordinates, not CSS selectors. For element-based selection, use `Runtime.evaluate` to get bounding rects, then pass coordinates.
- **Speed** — each command travels over the WebSocket relay with ~50–200ms round-trip (internet-latency dependent, unlike local CDP which is sub-millisecond). Batch operations in a single `Runtime.evaluate` where possible, rather than chaining many small CDP calls.
- **120s grace window** — after each command there's a 120s window before the session auto-closes. This is by design for workflow chaining, but long-running idle sessions will need a keepalive.
- **Runtime.evaluate serialization** — CDP's `Runtime.evaluate` returns JSON-serializable values only. Functions, symbols, DOM nodes, and circular references are not transferable. Use `--returnByValue` explicitly.

## Environment Variables

| Variable | Description |
|---|---|
| `CEKI_API_KEY` | Your API key (required) |

## API

### `connect(apiKey, options?) -> Client`

Establish a WebSocket connection to the relay. Returns a `Client` instance.

### `ConnectOptions`

| Field | Default | Description |
|---|---|---|
| `reconnect` | `true` | Auto-reconnect on disconnect |

### `client.search(filters?, limit?) -> BrowserOption[]`

Search for available browsers. Filters: `geo`, `language`, etc.

### `client.rent(scheduleId, opts?) -> Browser`

Rent a browser by schedule ID. Waits up to 60s for a match. Options:
- `human` — `'natural'` (default), `'careful'`, or `null` (no humanization)
- `maskingMode` — enable masking
- `fingerprint` — `true`, `false`, or fingerprint object

### `client.resume(sessionId, opts?) -> Browser`

Resume an existing session within its 120s grace window.

### `client.joinSession(sessionId, opts?) -> Browser`

Join an already-running session as a controller (e.g. an invitation / join
link to a live session). Sends the relay's `join` message and resolves once the
relay answers `join_ok`. The session already exists, so there is no rent and no
API call; `join_ok` carries only the session id — pass `opts.scheduleId` when
you know the browser's schedule id if you need `browser.scheduleId`, and fetch
chat topic metadata separately (`GET /api/sessions/{id}`).

### `client.close()`

Close all sessions and the connection.

## Browser Methods

```typescript
await browser.navigate(url)                      // Navigate, then return the page graph (nodes + compact)
await browser.navigate(url, 30000, { content: false })  // Navigation only, skip the graph
await browser.navigate(url, 30000, { solveChallenge: true })  // Click through a Cloudflare interstitial
await browser.solveChallenge()                    // Click through a challenge on the current page
await browser.click(x, y)                         // Click at coordinates
await browser.type(text)                          // Type text — one Ceki.typeText command; extension does per-char keydown/keyUp + humanizer delays
await browser.scroll({ deltaY: -300 })            // Scroll
await browser.screenshot({ format: 'png' })       // Screenshot as Buffer
await browser.screenshot({ format: 'base64' })    // Screenshot as {data: string}
await browser.snapshot()                           // Screenshot + chat history
await browser.switchTab()                          // Switch browser tab
await browser.configure({ maskingMode: true })     // Configure session
await browser.upload(selector, pathOrBuffer)       // Upload file to input
await browser.send({ method, params })             // Raw CDP command
await browser.close()                              // End session (alias: release)
await browser.waitUntilEnded()                     // Block until session ends
```

## Chat

```typescript
await browser.chat.send('Please solve the captcha')
await browser.chat.sendImage('/tmp/screenshot.png')
const messages = await browser.chat.history({ since: ts, limit: 50 })
browser.chat.onMessage(msg => console.log(msg.text))
```

## Profile (cookies + storage)

```typescript
// Export profile
const profile = await browser.profile.export({
  domains: ['.reddit.com', 'reddit.com'],
});
fs.writeFileSync('profile.json', JSON.stringify(profile));

// Import profile in next session
const saved = JSON.parse(fs.readFileSync('profile.json', 'utf-8'));
await browser.profile.import(saved);
```

## Browser Vault (server-stored sessions)

The **vault** stores a browser snapshot (cookies + per-origin localStorage/sessionStorage + fingerprint) on the Ceki API (`/api/vault/sessions`, encrypted server-side) so you can restore it on a **different** browser later — the same session profile across machines.

Two surfaces:

**`client.vault`** — HTTP CRUD on vault sessions (no live browser needed):

```typescript
// List your vault sessions
const sessions = await client.vault.list();
for (const s of sessions) {
  console.log(s.id, s.label, s.urls);
}

// Fetch one session with its decrypted profile envelope
const session = await client.vault.get(8);
const data = session.data; // {cookies, localStorage, sessionStorage, fingerprint, urls, collectedAt}
```

**`browser.vault`** — snapshot save / restore from a rented browser:

```typescript
// 1. On browser A — export the current state into a NEW vault session
const vaultId = await browser.vault.save({ label: 'vc.ru session' });

//    or overwrite the session you rented with (browser was rented with vault=8)
const vaultId = await browser.vault.save(); // PUT onto the bound id

// 2. On browser B (or the same one later) — rent WITH the vault profile
const browserB = await client.rent(scheduleId, { vault: vaultId });
// cookies applied immediately, localStorage/sessionStorage buffered by the
// extension and flushed on first navigation to each origin
await browserB.navigate('https://vc.ru');

//    or restore the profile mid-session
await browser.vault.restore(vaultId);
```

Notes:
- Vault restore uses `session.configure(profile=...)` — the extension applies cookies first, then buffers localStorage/sessionStorage until the first navigation to each origin (Vault 3+ extension required).
- When `vault=<id>` is passed to `rent()`, the browser is bound to that vault session: a later `browser.vault.save()` overwrites it (PUT).
- The vault endpoints resolve the bearer token to a **user** (Sanctum); pass a user token as `apiKey` for vault operations if the agent-key path returns 401.
- `browser.profile.export()` (local blob) and `browser.vault.save()` (server) are complementary: the first keeps the blob agent-side, the second stores it encrypted on the API.

The CLI equivalent is `ceki vault list|get|save|apply|delete` (plain HTTPS, no relay session), and `ceki rent --vault <id>` restores a profile on a fresh rent.

## Human Mode

Behavioral humanization is **ON by default** in both `main` and `incognito` profile modes:

- **Typing** — per-character keystrokes with natural inter-key cadence + jitter (extension-side, `Ceki.typeText`).
- **Mouse** — clicks are preceded by a bezier mousemove trajectory (8–35 intermediate `mouseMoved` events), so the page sees a real pointer trail instead of a teleport.

Fingerprint Tier-2 (UA / timezone / WebGL overrides) stays OFF in `main` mode to preserve the provider's identity — separate from behavioral humanization.

```typescript
// Default: behavioral humanizer ON (natural profile)
const browser = await client.rent(scheduleId);

// Explicit profile
const browser = await client.rent(scheduleId, { human: 'careful' });

// Disable session-wide humanization
const browser = await client.rent(scheduleId, { human: null });
```

### Per-call disable

Pass `{ human: false }` to flatten **just one call**, without leaking jitter to siblings:

```typescript
await browser.type('user@example.com', { human: false });   // flat keystrokes
await browser.click(120, 240, { human: false });            // straight pointer jump
await browser.scroll({ deltaY: -300, human: false });
```

The CLI equivalent is `--no-human` / `--raw` on `type`, `click`, `scroll`, `navigate`. Both flags mean "this call only".

### Environment overrides

- `CEKI_HUMAN_PROFILE` — Override default profile name (`careful`)
- `CEKI_HUMAN_PROFILE_PATH` — Path to custom JSON profile file
- `CEKI_HUMAN_DISABLE=1` — **Global kill-switch**: disable humanization for every call regardless of per-call `human:` arguments or CLI flags

## Error Classes

| Exception | Cause |
|---|---|
| `AuthError` | Invalid API key or token revoked |
| `RateLimitExceeded` | Too many requests. Has `.retryAfter` (seconds) |
| `InsufficientFunds` | Account balance too low |
| `SessionEnded` | Provider ended the session. Has `.reason` |
| `SessionNotFound` | Session ID not found |
| `SessionExpired` | Session grace window expired |
| `NotOwner` | Not the session owner |
| `CdpUnrecoverable` | CDP connection lost permanently |
| `ConnectionLost` | Relay connection lost after max reconnects |
| `TimeoutError` | Operation timed out |
| `TransportError` | WebSocket or HTTP transport error |
| `ChatSendFailed` | Chat message failed to send |

## CLI

The SDK installs a `ceki` CLI binary on your PATH.

### Install

```bash
npm install -g @ceki/sdk
```

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `CEKI_API_KEY` | yes | Agent token (`ag_...`) |
| `CEKI_HOME` | no | State root (default `~/.ceki`): sessions, `providers.json`, autoupdater log/marker |
| `CEKI_DAEMON_PORT` | no | Daemon port (default `18777`) — set per contour |
| `CEKI_API_URL` / `CEKI_RELAY_URL` | no | API/relay base URLs (default prod) — set for a dev contour |

#### Prod and dev on one host

A daemon rents through the URL it was started with, so a CLI must not route
at a daemon of another contour. The daemon reports its contour in `/health`
(`api_url`) and the CLI ignores a daemon whose `api_url` differs from its own.

Give a dev contour its own state directory, port and URLs:

```bash
export CEKI_HOME=$HOME/.ceki-dev
export CEKI_DAEMON_PORT=18778
export CEKI_API_URL=https://dev-api.example.test
export CEKI_RELAY_URL=wss://dev-relay.example.test/ws/agent
```

Prod needs nothing — the defaults are prod. The autoupdater unit is also
derived from `CEKI_HOME`, so a dev autoupdater never fights the prod unit.

### Quick start

```bash
export CEKI_API_KEY=ag_...

SCHEDULE=$(ceki search --limit 1 | jq -r '.[0].schedule_id')
SID=$(ceki rent --schedule $SCHEDULE | jq -r .session_id)
ceki navigate $SID https://example.com
ceki snapshot $SID -o snap.png
ceki stop $SID
```

The CLI persists session state locally — after `rent` it saves the session ID so subsequent commands resume it by SID without re-renting.

### Token-lean page graph (`ceki page` / `ceki action`)

For agent workflows, `snapshot` (a screenshot) is expensive to *read*: every
page view costs a vision call. The SDK ships an optional **zerodom**-powered
interaction graph — a deterministic, token-lean DOM→graph that lets the agent
see interactive nodes (`[04] a 'Arts and Humanities'`) and act on them by
number, without screenshots or OCR:

```bash
npm install @vexralabs/zerodom   # optional, enables page/action

ceki page $SID                  # → {nodes: [...], compact: "[01] a 'Home' …", url}
ceki action $SID 'click[04]'    # click node 04 (CSS selector resolved internally)
ceki action $SID 'fill[02]:crypto'  # type into node 02
```

`page` returns the graph as `compact` text plus each node's CSS `selector`/
`action` for use with `action`. `action` re-renders the graph after the
operation and returns a `+`/`-`/`~` diff of what changed — the agent sees the
delta, not the whole page.

Programmatic (TypeScript):

```ts
import { connect } from '@ceki/sdk';

const client = await connect('ag_...');
const { browser } = await client.rent({ scheduleId: SCHEDULE });

// navigate() returns the loaded page as the same graph — no page() call needed
const g = await browser.navigate('https://news.ycombinator.com');
console.log(g.compact);                        // "[01] a 'Hacker News' ..."
console.log(g.nodes);                          // [{id, type, label, selector, action, href}, ...]

await browser.act('fill[02]:crypto');          // type into search
await browser.act('click[03]');                // submit search
const { diff } = await browser.act('click[04]');

const later = await browser.page();            // re-read the graph any time
```

`navigate()` waits for the new document before parsing and returns `nodes` +
`compact` — the page's actionable body, not the raw `<html>/<head>` markup.
It resolves after `Page.navigate` only *starts* loading, so reading straight
away would otherwise hand back the previous document. Pass
`{ content: false }` to skip the parse when you are navigating in a loop.

`ok` tells you whether the page actually loaded: a navigation that fails with
`net::ERR_NAME_NOT_RESOLVED` still resolves, so it is reported as
`{ ok: false, errorText }` (and the error page is not parsed). `url` is the
tab's real location **after redirects** — `http://wikipedia.org/` reports
`https://www.wikipedia.org/` — so the graph and the url always describe the
same document.

`@vexralabs/zerodom` is an **optional** dependency — the core SDK works
without it; `page()`/`act()` throw a clear error until it's installed, and
`navigate()` returns `{ok, url, frameId, warning}` instead of the graph.

#### Cloudflare interstitials

Some sites answer a real browser with a Cloudflare "Just a moment..." page
instead of the content. That page can be clicked through from a real browser —
it is a checkbox, not an unsolvable puzzle. Pass `solveChallenge: true` to
opt in:

```ts
const g = await browser.navigate('https://example.com/', 30000, { solveChallenge: true });
if (g.challengeSolved) console.log('cleared a challenge');
```

With the flag on, `navigate()` classifies the page right after load. A
challenge is clicked through (a small grid of points around the centre of the
viewport, re-checked after each click — bounded by a time budget), then the
document is waited on and classified again before the graph is parsed. The
result carries `challengeSolved: true`.

A hard refusal is never clicked through and throws `CloudflareChallengeError`
with a `kind`:

| `kind` | Meaning |
|---|---|
| `ip` | Egress IP refused ("Humans only", error 1020, network-security block) |
| `geo` | The target does not serve the egress region |
| `verification` | "Additional Verification Required", no widget to click |
| `unknown` | The page could not be read (CDP failure) or the challenge did not clear |

`browser.solveChallenge(opts?)` does the same on the current page without
navigating, returning `{ solved, kind? }` instead of throwing; the default
budget is 25 s.

By default the flag is **off** and `navigate()` sends no extra CDP commands —
the classification and clicks only happen when you ask for them. The pure
detector is exported too: `import { looksLikeChallenge } from '@ceki/sdk'`.

### Commands

#### Discovery and lifecycle

| Command | Description |
|---|---|
| `search [--limit N] [--filter K=V]…` | List available browsers |
| `my-browsers` | List browsers with pre-arranged rent contracts |
| `rent --schedule ID [--mode incognito\|main] [--fingerprint-from FILE]` | Rent a browser |
| `sessions [--all] [--limit N] [--json]` | List your sessions |
| `stop SID` | End a session |
| `wait SID` | Block until the session ends |

#### Daemon

The CLI routes through a background daemon so sessions survive between
commands. It is a long-lived process, so it keeps the SDK build it started
with — upgrading the package does not reach it.

| Command | Description |
|---|---|
| `daemon start` | Start the daemon (HTTP IPC on `127.0.0.1:18777`) |
| `daemon stop` | Stop it |
| `daemon restart` | Restart it, picking up the installed SDK version |
| `daemon status` | Print `pid`, the daemon's `version`, the CLI's `cli_version`, `stale`, and live `sessions` |

After an upgrade the daemon is restarted automatically: when the CLI finds a
daemon running a different version, it checks `/health` for live sessions and
restarts only when the daemon holds none. If sessions are in flight it warns
and leaves the old build running — a rental is not interrupted by an upgrade.
A restart preserves the daemon's own environment and working directory: its
agent token and rent schedules are inherited from the process being replaced,
never from the shell that ran the command. If that environment cannot be read,
the restart is refused rather than silently re-homing the daemon onto whichever
account happened to invoke it.

Set `CEKI_DAEMON_NO_AUTOUPDATE=1` to manage the daemon yourself. Daemons older
than this feature report no version at all, which also counts as stale.

#### Provider (run a browser provider)

Turn this machine into a provider: the CLI pulls the published provider image
(`iwedmak/provider` on Docker Hub, `ghcr.io/ceki-me/docker-browser` as a
fallback; `--source build` for a local docker-browser checkout) and runs it
**detached**, recording the instance in `~/.ceki/providers.json` (absolute
env-file path, extra env, proxy and daemon flags — everything needed to
recreate it on update).

The provider runs in **daemon mode** (`CEKI_DAEMON=1`) by default: one
long-lived provider connection and a dedicated browser per incoming rent.
Pass `--app` to run the classic single-browser app launcher instead
(`CEKI_DAEMON=0`). The concurrent-rental cap comes from the schedule's
`max_sessions` setting; `--max-sessions N` overrides it.

| Command | Description |
|---|---|
| `provider run --token T [--name N] [--source auto\|hub\|ghcr\|build] [--build-dir DIR] [--env-file PATH] [--env K=V]… [--proxy URL] [--proxy-bypass EXTRA] [--app] [--max-sessions N] [--daemon-port N] [--cdp-start N] [--display-start N] [--persist] [--storage-key K] [--viewport WxH] [--relay-url URL] [--api-url URL] [--verbose]` | Pull, start detached, record in the registry (`--app` for single-browser app mode) |
| `provider ls [--json]` | List registered instances and whether their container is running |
| `provider logs NAME [--tail N]` | Container logs |
| `provider down NAME` / `provider down --all` | Stop and unregister |
| `provider rm NAME` | Same as `down` |

`--env-file` is stored by absolute path and re-used on every recreate, so the
env values are not lost when the autoupdater rolls a container to a new image.
`--relay-url` / `--api-url` are dev-only explicit overrides (not forwarded by
default).

#### Autoupdater

Installed with the SDK as a host service (`ceki-autoupdater.service`; a lazy
install happens on the first CLI run when npm skipped the postinstall script).
Every 15 minutes, independently:

- **SDK package** — compares the installed version with `registry.npmjs.org`;
  installs a newer one and restarts the daemon only when the daemon holds no
  live sessions. If the daemon stays busy for more than 6 hours with a pending
  update, the update is applied anyway (the daemon restarts, live sessions
  end). Failures retry next tick, silently. Set
  `CEKI_AUTOUPDATER_NO_FORCE=1` to never force the update — it will then wait
  for an idle daemon indefinitely.
- **Provider images** — compares each tag's digest with the running
  container's; skips a digest that already failed 3 times until the tag moves;
  defers while the provider has active rentals (`/api/browser/sessions`) or
  they cannot be verified; pulls, recreates with the saved parameters, waits
  up to 300 s for running+online (`/api/browser/me`), rolls back on failure
  and reports to `POST /api/user/notification` (best-effort, never fatal).
  Stopped providers are not restarted.

| Command | Description |
|---|---|
| `autoupdater install [--interval SEC]` | Install/enable the systemd service (default 900 s) |
| `autoupdater uninstall` | Remove the service |
| `autoupdater status` | Unit path, active state, installed version |
| `autoupdater run [--interval SEC] [--once]` | Run the loop in the foreground |
| `autoupdater logs [--tail N]` | Tail `~/.ceki/autoupdater.log` |
| `update [--check]` | One manual tick (or just print installed vs latest) |

`CEKI_AUTOUPDATER_DISABLE=1` turns the service off.
`CEKI_AUTOUPDATER_NO_FORCE=1` disables the 6-hour force-update path: the SDK
package then waits for an idle daemon (no live sessions) before installing.

#### Browser control

| Command | Description |
|---|---|
| `navigate SID URL [--no-human\|--raw] [--no-content] [--viewport-only] [--solve-challenge]` | Open URL and print the page graph (humanized by default; `--no-human` skips pre/post delays, `--no-content` skips the graph, `--solve-challenge` clicks through a Cloudflare challenge page) |
| `click SID X Y [--no-human\|--raw]` | Click at viewport coordinates (mousemove trail ON by default; `--no-human` for direct jump) |
| `type SID TEXT [--selector CSS] [--no-human\|--raw]` | Type text (humanized by default; `--no-human` for flat keystrokes) |
| `scroll SID X Y DY [--no-human\|--raw]` | Scroll from (X, Y) by `DY` pixels (eased by default; `--no-human` for raw CDP wheel) |
| `screenshot SID -o FILE [--format png\|jpeg] [--full]` | Save screenshot |
| `snapshot SID -o FILE` | Screenshot + new chat messages |
| `page SID [--url URL]` | Token-lean interaction graph (zerodom) |
| `action SID NODE [--value TEXT]` | Act on a graph node: `click[45]` / `fill[45]:text` |
| `switch-tab SID` | Switch active tab |
| `upload SID --selector CSS --file PATH [--filename NAME]` | Attach file to `<input type="file">` |

#### Chat with host

| Command | Description |
|---|---|
| `chat SID send TEXT` | Send message to host |
| `chat SID next [--timeout SEC]` | Wait for next host message |
| `chat SID history [--since TS] [--limit N]` | Fetch chat history |
| `chat SID send-image --image PATH [--text MSG]` | Send image to host |

#### Advanced

| Command | Description |
|---|---|
| `profile SID export -o FILE [--domains CSV] [--no-session-storage]` | Export cookies / localStorage |
| `profile SID import -i FILE` | Import previously exported profile |
| `request-captcha SID [--acceptance SEC] [--completion SEC] [--manual]` | Ask host to solve CAPTCHA |
| `configure SID [--masking-mode VAL] [--fingerprint VAL]` | Toggle masking / fingerprint |
| `cdp SID --method METHOD [--params JSON]` | Raw CDP command |

#### Contract events

| Command | Description |
|---|---|
| `contract tasks [cid] [--page N] [--per-page N] [--max-pages N]` | List contract events — **one page** |
| `contract tasks [cid] --all` | Walk every page, dedup by event `id` |

`contract tasks` returns a paginated response (`data[]` plus `current_page`, `last_page`, `per_page`, `total`). **The default is a single page of 50 events, not the whole contract** — on a large contract that is a small fraction of the events. Pass `--all` when you need the complete set (browser-occupancy checks, platform dedup, finding stuck tasks).

`--page` selects one page (1-based); `--per-page` sets the page size and must be an integer in `1..100`. `--all` walks every page up to `last_page` and merges the results, keeping one copy per event `id` — the backend pages over a moving ordering, so consecutive pages can overlap. `--all` and `--page` are mutually exclusive. `--max-pages` (default `200`) caps how far `--all` will walk.

Two things to know when reading the output:

- `total` counts **top-level** events only, while each page's `data[]` also includes their descendant events. So `data.length` is normally larger than `per_page`, and the sum across pages is larger than `total`. Use `total` and `last_page` as progress signals, never `data.length`.
- `{all: true}` in the SDK (`ContractClient.tasks(cid, {all: true})`) returns the merged set and flags `truncated: true` when `maxPages` stopped the walk before `last_page`.

### Output and errors

Successful commands write a single JSON line to stdout. Errors go to stderr as `{"error": "...", "code": "..."}`. Pipe stdout through `jq` to chain commands.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | generic error |
| `2` | `CEKI_API_KEY` not set |
| `3` | session not found or not owner |
| `4` | timeout |
| `5` | network / connection error |
| `130` | interrupted (Ctrl-C) |

Full reference (with EN+RU): https://browser.ceki.me/docs#cli

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
