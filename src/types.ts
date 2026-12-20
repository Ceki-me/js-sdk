export interface ConnectOptions {
  apiUrl?: string;
  relayUrl?: string;
  chatUrl?: string;
  basicAuth?: [string, string];
  reconnect?: boolean;
}

export interface BrowserOption {
  schedule_id: number;
  user_id?: number | null;
  geo?: string | null;
  language?: string | null;
  languages?: string[];
  domain_allowed?: string[] | null;
  skills?: string[];
  price_per_min: number;
  rating?: number | null;
  online: boolean;
  currency?: string | null;
  kal_id?: number | null;
  profile_mode?: 'main' | 'incognito' | null;
  allowed_domains?: string[] | null;
}

export interface Match {
  session_id: string;
  schedule_id: number;
  event_id?: string | null;
  chat_topic_id?: string | null;
  provider_user_id?: number | null;
  started_at?: number;
  browser_info?: Record<string, unknown>;
}

export interface ChatMessage {
  id: string;
  topic_id: string;
  sender_id?: number | null;
  text?: string | null;
  media?: Record<string, unknown>[] | null;
  type: string;
  created_at: string;
  edited_at?: string | null;
  deleted_at?: string | null;
  action?: {
    kind: string;
    event_id: number;
    data?: Record<string, unknown>;
  } | null;
}

export interface ReadReceipt {
  topic_id: string;
  last_read_message_id: string;
  read_at: number;
}

export interface Snapshot {
  screenshot: string;
  chat: ChatMessage[];
  ts: Date;
}

export interface Profile {
  schema_version: number;
  fingerprint?: Record<string, unknown> | null;
  origin?: string;
  cookies?: Record<string, unknown>[];
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
}

export interface RentOptions {
  human?: 'natural' | 'careful' | null;
  maskingMode?: boolean;
  fingerprint?: boolean | Record<string, unknown>;
  mode?: 'incognito' | 'main';
  pacingProfile?: string;
  /**
   * Restore a vault session profile after rent: a vault session id (fetched
   * from the API and bound to the browser so a later `browser.vault.save()`
   * PUTs back onto it) or a raw profile envelope dict.
   */
  vault?: number | Record<string, unknown>;
  /**
   * Multi-rent slot (ev 14954): which parallel-session slot this rent targets.
   * A balance worker holds one slot per browser; the same (browser, slot) pair
   * re-rents the same live session, different slots are distinct sessions.
   * 1..64.
   */
  slot?: number;
  /**
   * CloudBrowser subscription rent (type 3). Rent a free browser of the
   * subscription's group at $0/min — the owner already paid the monthly fee.
   *
   * When set, `scheduleId` in `rent()` becomes optional: the SDK resolves the
   * currently free browser of the group over REST (`POST /api/sessions
   * {subscription_id}`) and then forwards the id in the rent message. The
   * subscription is what authorizes a browser marked `private` — browsers in
   * subscription groups are private, so a rent without this id is refused
   * with 403 `browser_private`.
   */
  subscriptionId?: number;
}

/**
 * Options for `joinSession()` — joining an already-running session as a
 * controller via the relay's `join` message.
 */
export interface JoinSessionOptions extends RentOptions {
  /**
   * Schedule (browser) id the session belongs to, when the caller knows it.
   * The relay's `join_ok` carries only the session id, so this is what fills
   * `Browser.scheduleId` for a joined session (0 when omitted).
   */
  scheduleId?: number;
}

/** A CloudBrowser (type 3) subscription returned by `mySubscriptions()`. */
export interface SubscriptionInfo {
  subscription_id: number;
  type?: string;
  group?: {
    id: number;
    label: string;
    icon?: string | null;
  } | null;
  /** Member browsers of the group (agent endpoint only). */
  browsers?: SubscriptionBrowser[];
  plan_key?: string | null;
  geo_key?: string | null;
  expires_at?: string | null;
}

export interface SubscriptionBrowser {
  browser_id: number;
  name?: string | null;
  geo?: string | null;
  browser_name?: string | null;
  online?: boolean;
}

/**
 * Outbound proxy for a rental.
 *
 * Applied by the extension through `chrome.proxy.settings`, scoped to the
 * rental's incognito window — the provider's own traffic keeps its normal
 * route. Applied as a per-rent override that is restored when the session
 * ends, so it does not leak into the next rental.
 *
 * Set it BEFORE the first navigation. The profile is warmed against one egress
 * IP: cookies and fingerprint are tied to it, and switching mid-session makes
 * the pair inconsistent, which is exactly what challenge systems look for.
 */
export interface ProxyConfig {
  scheme?: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/**
 * Vault session `data` envelope — the decrypted profile payload stored on
 * `/api/vault/sessions` (see ceki-reserch SPEC_VAULT_SESSIONS.md) and
 * accepted by the extension's `session.configure(profile=...)`.
 */
export interface VaultEnvelope {
  fingerprint?: Record<string, unknown>;
  cookies?: SettableCookie[];
  localStorage?: Record<string, Record<string, string>>;
  sessionStorage?: Record<string, Record<string, string>>;
  urls?: string[];
  collectedAt?: string;
  /** Free-form credentials/notes attached by the caller (e.g. CLI --meta). */
  meta?: Record<string, unknown>;
}

/**
 * Cookies in CDP Network.setCookies format (Network.CookieParam), i.e. the
 * settable subset after `sanitizeCookies` strips CDP-only diagnostic fields.
 */
export interface SettableCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: number;
  sameSite?: 'Strict' | 'Lax' | 'None' | undefined;
  session?: boolean;
}

/**
 * Profile shape accepted by `session.configure(profile=...)` (extension
 * Vault 3+): cookies applied immediately, localStorage/sessionStorage
 * per-origin buffered until first navigation to each origin. Fingerprint is
 * a separate top-level configure field, NOT inside the profile.
 */
export interface VaultProfile {
  cookies?: SettableCookie[];
  localStorage?: Record<string, Record<string, string>>;
  sessionStorage?: Record<string, Record<string, string>>;
}

export interface ScreenshotOptions {
  format?: 'base64' | 'png';
  fullPage?: boolean;
  /** @internal CDP image format override */
  _cdpFormat?: 'png' | 'jpeg';
}

/**
 * Params for {@link Browser.startScreencast} — mirror CDP Page.startScreencast.
 * Intersected with `Record<string, unknown>` so it flows into `send()`'s
 * `params` slot without an index-signature cast.
 */
export type ScreencastOptions = Record<string, unknown> & {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  everyNthFrame?: number;
  maxFrameRate?: number;
};

export interface ScrollOptions {
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
}

export interface ProfileExportOptions {
  domains?: string[];
  includeSessionStorage?: boolean;
}

export interface ChatHistoryOptions {
  limit?: number;
  beforeId?: string;
  since?: string;
}

export interface SessionInfo {
  id: number;
  schedule_id: number;
  started_at: string | null;
  ended_at: string | null;
  status: string;
  duration: number;
  earned: number;
  price_per_min: number;
  renter: Record<string, unknown>;
  provider: Record<string, unknown>;
  data: Record<string, unknown>;
}

export interface CaptchaOptions {
  acceptanceTimeout?: number;
  completionTimeout?: number;
  autoAccept?: boolean;
}

export interface CaptchaResult {
  solved: boolean;
  proofMessageId: string | null;
  cancelReason: string | null;
  childEventId: number;
  correctionId: number | null;
  acceptWork: () => Promise<void>;
  rejectWork: (reason?: string) => Promise<void>;
}

export interface DownloadMeta {
  guid: string;
  url: string;
  suggestedFilename: string;
  totalBytes: number;
  mimeType: string;
}

export interface DownloadChunk {
  guid: string;
  seq: number;
  total: number;
  payload: string;
}

export interface DownloadEvent {
  type: 'download-meta' | 'download-chunk';
  guid: string;
  url?: string;
  suggestedFilename?: string;
  totalBytes?: number;
  mimeType?: string;
  seq?: number;
  total?: number;
  payload?: string;
}
