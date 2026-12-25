/**
 * Cloudflare interstitial detection and click-through.
 *
 * A managed/Turnstile challenge is satisfiable from a real browser: it is a
 * checkbox, not an unsolvable puzzle. What it does not do is resolve on its
 * own — waiting produces nothing. The widget sits near the horizontal centre
 * at roughly 42–46% of viewport height, so a small grid around that point is
 * enough to click it without shipping a visual matcher.
 *
 * Everything here is opt-in: none of these functions run unless the caller
 * asks for it (`navigate(..., { solveChallenge: true })` or
 * `browser.solveChallenge()`). The default navigation path stays untouched.
 */

/** States a page can be in after classification. */
export type PageState = 'ok' | 'challenge' | 'blocked' | 'unknown';

/** Why a target refused the request. */
export type BlockKind = 'geo' | 'ip' | 'verification';

/** What the wrong kind of page can tell us about itself. */
export interface PageClassification {
  state: PageState;
  kind?: BlockKind;
}

/** Minimal surface the challenge helpers need from a browser. */
export interface ChallengeBrowser {
  send(
    cdp: { method: string; params?: Record<string, unknown> },
    timeout?: number,
  ): Promise<unknown>;
  click(x: number, y: number): Promise<void>;
}

/** Click grid fractions, relative to the CSS layout viewport. */
export const CHALLENGE_CLICK_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.42], [0.5, 0.44], [0.5, 0.46], [0.5, 0.4],
  [0.5, 0.48], [0.44, 0.44], [0.56, 0.44], [0.5, 0.38],
];

/** How long to let the challenge re-evaluate after a click. */
export const CHALLENGE_CLICK_WAIT_MS = 3500;

/**
 * Does this markup look like a Cloudflare interstitial?
 *
 * A pure function over the delivered HTML, so it can be applied to the artifact
 * itself rather than to a live page that may change under us. Requires both a
 * challenge marker and the interstitial copy: a real page can mention
 * "Just a moment" in a blog post, and a challenge page always carries the
 * widget or the challenge-platform script.
 */
export function looksLikeChallenge(html: string): boolean {
  const head = html.slice(0, 20_000);
  const hasMarker =
    head.includes('cf-chl-widget') ||
    head.includes('challenges.cloudflare.com') ||
    head.includes('/cdn-cgi/challenge-platform/');
  if (!hasMarker) return false;

  return /just a moment|attention required|humans only|checking your browser|verify you are human|performing security verification/i.test(
    head,
  );
}

/**
 * Classify the current page as a solvable challenge, a hard block, or neither.
 *
 * The distinction matters twice over. A solvable challenge has a Turnstile
 * widget and can be clicked through. A hard block cannot — clicking around on
 * it navigates to Cloudflare's help pages.
 *
 * Three refusal shapes are recognised, and they are not interchangeable:
 *
 *   geo           "does not provide services in your region" — the egress
 *                 region is wrong; retrying or clicking will not help.
 *   ip            Cloudflare's "Humans only" page: a Ray ID is printed, and no
 *                 interactive widget is rendered anywhere. Detected quickly so
 *                 the click grid is not fired into empty space.
 *   verification  "Additional Verification Required": Cloudflare refuses and
 *                 offers no widget. Reads as a policy refusal, not a burn.
 *
 * The widget markers are checked in BOTH the live DOM and the serialized
 * document. Light-DOM queries alone miss managed/Turnstile challenges: the
 * widget lives in a closed shadow root, so `[id^=cf-chl-widget]` and
 * `iframe[src*="challenges.cloudflare.com"]` do not match, while
 * `/cdn-cgi/challenge-platform/` is still in the markup. Keep the marker list
 * in sync with {@link looksLikeChallenge}.
 *
 * A CDP failure yields `unknown`, never `ok`: an unreadable page is not a
 * verified-clean page.
 */
export async function classifyPage(
  browser: ChallengeBrowser,
  timeout = 15000,
): Promise<PageClassification> {
  const value = await readString(browser, CLASSIFY_EXPRESSION, timeout);

  if (value === 'challenge') return { state: 'challenge' };
  if (value === 'blocked-geo') return { state: 'blocked', kind: 'geo' };
  if (value === 'blocked-ip') return { state: 'blocked', kind: 'ip' };
  if (value === 'blocked-verification') return { state: 'blocked', kind: 'verification' };
  if (value === null) return { state: 'unknown' };
  return { state: 'ok' };
}

/**
 * Click through a Cloudflare interstitial until the page reads back clean or
 * the deadline arrives. Returns true when the page is `ok` again.
 *
 * Every call is bounded: an unbounded getLayoutMetrics or click on a stalled
 * transport would hang past the caller's budget.
 */
export async function solveChallengePage(
  browser: ChallengeBrowser,
  deadline: number,
): Promise<boolean> {
  const stepBudget = () => Math.max(1500, Math.min(8000, deadline - Date.now()));

  const metrics = await browser
    .send({ method: 'Page.getLayoutMetrics' }, stepBudget())
    .catch(() => null);
  if (metrics === null) return false;
  // The metrics reply is the CDP result itself: either flat at the top or
  // nested under `result` in the P2P DataChannel envelope.
  const m = metrics as Record<string, unknown>;
  const inner = m.result as Record<string, unknown> | undefined;
  const root = inner && typeof inner === 'object' &&
    (inner.cssLayoutViewport !== undefined || inner.layoutViewport !== undefined)
    ? inner
    : m;
  const viewport =
    (root.cssLayoutViewport as Record<string, unknown> | undefined) ??
    (root.layoutViewport as Record<string, unknown> | undefined);
  const width = Number(viewport?.clientWidth ?? 1920);
  const height = Number(viewport?.clientHeight ?? 1080);

  for (const [fx, fy] of CHALLENGE_CLICK_POINTS) {
    // Leave room for the post-click wait and detection; starting a click we
    // cannot finish is worse than giving up.
    if (Date.now() + 4000 >= deadline) return false;

    await browser.click(Math.round(width * fx), Math.round(height * fy)).catch(() => {
      // A click outside any target is harmless; keep trying other points.
    });

    // Give the challenge a moment to re-evaluate before checking again.
    await new Promise((r) => setTimeout(r, CHALLENGE_CLICK_WAIT_MS));

    // Only a page that reads back as clean counts as solved. `unknown` means
    // the check could not run, which is not the same as "no challenge here".
    if ((await classifyPage(browser, stepBudget())).state === 'ok') return true;
  }

  return false;
}

/** Single-evaluate page classifier. Kept as one constant so the expression is
 * read as written — regex escapes and all. */
const CLASSIFY_EXPRESSION = String.raw`(() => {
  const text = document.body ? document.body.innerText.slice(0, 800) : '';
  const title = document.title || '';

  // Geo refusal: plain text, no challenge machinery at all.
  if (/does not provide services in your region|not available in your (country|region)|unavailable for legal reasons/i.test(text)) {
    return 'blocked-geo';
  }

  // Non-Cloudflare blocks. These carry no challenge markers at all, so every
  // CF-shaped check misses them.
  if (/you'?ve been blocked by network security|blocked by network security|access to this page has been denied|request blocked|your request has been blocked/i.test(text)) {
    return 'blocked-ip';
  }

  // Cloudflare refuses and offers no interactive widget.
  if (/additional verification required/i.test(text)) return 'blocked-verification';
  if (/error 1020|access denied/i.test(text) && /ray id/i.test(text)) return 'blocked-ip';

  // "Humans only" block page: it carries a Ray ID but no clickable widget.
  // A real interstitial always renders one somewhere; this one never does.
  const hasRayId = /ray id:\s*[a-f0-9]{8,}/i.test(text);
  const widgetVisible =
    !!document.querySelector('[id^=cf-chl-widget]') ||
    !!document.querySelector('iframe[src*="challenges.cloudflare.com"]');
  const anyVisible = [...document.querySelectorAll('body *')].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 20 &&
      (el.tagName === 'IFRAME' || el.tagName === 'INPUT' || el.tagName === 'BUTTON');
  });
  if (hasRayId && !widgetVisible && !anyVisible &&
      /humans only|mistakenly block|security protections/i.test(text)) {
    return 'blocked-ip';
  }

  // Challenge markers in both the live DOM and the serialized document.
  const html = document.documentElement
    ? document.documentElement.outerHTML.slice(0, 20000)
    : '';
  const hasWidget =
    !!document.querySelector('[id^=cf-chl-widget]') ||
    !!document.querySelector('iframe[src*="challenges.cloudflare.com"]') ||
    html.includes('cf-chl-widget') ||
    html.includes('challenges.cloudflare.com') ||
    html.includes('/cdn-cgi/challenge-platform/');

  const interstitial = /just a moment|attention required|humans only|checking your browser|verify you are human|performing security verification/i
    .test(title + ' ' + text.slice(0, 400));

  return hasWidget && interstitial ? 'challenge' : 'ok';
})()`;

/** Read a string out of `Runtime.evaluate`, or null when the call failed. */
async function readString(
  browser: ChallengeBrowser,
  expression: string,
  timeout: number,
): Promise<string | null> {
  try {
    const resp = await browser.send(
      { method: 'Runtime.evaluate', params: { expression, returnByValue: true } },
      timeout,
    );
    const value = unwrapEvaluate(resp as Record<string, unknown> | null)?.value;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Unwrap a CDP reply to its body. Mirrors the browser's envelope handling:
 * the plain `{result: {...}}` shape and the P2P DataChannel variant that nests
 * one level deeper (`{result: {result: {...}}}`).
 */
function unwrapEvaluate(
  resp: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!resp || typeof resp !== 'object') return null;
  const first = resp.result as Record<string, unknown> | undefined;
  if (!first || typeof first !== 'object') return resp;
  const nested = first.result as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return nested;
  }
  return first;
}
