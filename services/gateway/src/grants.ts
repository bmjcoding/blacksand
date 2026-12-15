// Grant custody (spec §4): the owner's imported logins, one private file each, and the only code that changes them.
//
// - One `0600` file per `(provider, label)` the signed policy lists, `<state>/grants/<provider>--<label>.json`, replaced with
//   `writeAtomic`. It holds the kind, a binding digest, the secret fields dispatch needs, generation, expiry, last refresh, state,
//   the state a suspension keeps, the refresh attempt ID, backoff and the forced-refresh fixtures already consumed. No backups.
// - Every transition gets the next generation. Owner actions, the refresh's intent and its outcome are synchronous file writes, so
//   the event loop is the per-grant mutex: nothing interleaves inside one. The one asynchronous step is the refresh POST; while it
//   runs, any owner action moves the generation on, and the reply publishes only if generation and attempt ID still match.
//   Concurrent callers join the one refresh in flight. No lock is held across I/O.
// - The refresh (§4.3) syncs `credential/accept`, persists `refresh-ambiguous` with the attempt ID, then POSTs once to the pinned
//   URL with the CLI's own client ID and the last proven CLI User-Agent. Only an unsent request or a received refusal that rotated
//   nothing returns to `active` (with durable backoff); `invalid_grant`/`invalid_client` needs a sign-in; anything uncertain stays
//   `refresh-ambiguous` for good. Nothing here ever retries a refresh, and nothing runs on a timer or at open.
// - Failure rule: a write that fails leaves memory at the stricter of the old and new state. Loosening (import, activation,
//   resume, a refresh outcome back to active) publishes only after its file and record lines are durable; tightening (suspend,
//   delete, vendor refusal, needs-sign-in) takes effect in memory at once, and the caller is told when it is not durable.
//
// Where its protection ends: import checks shape, prefixes, issuer and client binding of what the owner uploads, not a vendor
// signature (the gateway makes no discovery or verification call). Deleting a grant replaces its file; the old bytes may survive
// on the medium, and local deletion revokes nothing at the vendor (§4.4).
import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { AtomicError, type FsOps, realFs, writeAtomic } from "./atomic.ts";
import { checkSecrets } from "./guard.ts";
import { Refusal } from "./http.ts";
import { parseStrictJson } from "./json.ts";
import { canonical, sha256, type GatewayPolicy, type Provider, type ProviderConfig, type Refresh } from "./policy.ts";
import type { ParsedRecord, RecordInput } from "./records.ts";
import { addHeaders, WireRefusal } from "./wire.ts";

export interface GrantLease {
  provider: Provider;
  label: string;
  kind: string;
  generation: number;
  bearer: string | null;
  apiKey: string | null;
  accountId: string | null;
  /** Every secret value this grant holds, for the response guard snapshot. */
  secrets: string[];
}

export type GrantState = "pending" | "active" | "refresh-ambiguous" | "needs-sign-in" | "vendor-refused" | "suspended" | "deleted";

export interface RefreshReply {
  /** Whether any request byte may have reached the vendor. */
  sent: boolean;
  status: number | null;
  headers: IncomingHttpHeaders;
  body: Buffer | null;
  error: "unsent" | "reset" | "timeout" | "too-large" | null;
}
/** The pinned refresh POST, built by the server from the checked transport; tests pass a stub-backed one. No redirect is followed. */
export interface RefreshTransport {
  (url: URL, o: { method: "POST"; headers: Record<string, string>; body: Buffer; timeoutMs: number; responseBytes: number }): Promise<RefreshReply>;
}

export interface GrantStoreOptions {
  now: () => number;
  /** The ordered record writer; throws RecordsUnavailable when a line cannot commit. `ordinary` lines stop at the reserve. */
  write: (r: RecordInput, ordinary?: boolean) => unknown;
  refresh: RefreshTransport;
  fs?: FsOps;
}

export interface CatalogueEntry {
  provider: string;
  label: string;
  kind: string;
  state: GrantState;
  generation: number;
  expiresAt: string | null;
  lastRefresh: string | null;
  bindingSha256: string | null;
}

interface Secrets {
  bearer: string | null;
  refresh: string | null;
  apiKey: string | null;
  accountId: string | null;
}

/** One grant file, as stored. Times are ms since the epoch in memory and ISO strings on disk. */
interface Grant {
  provider: Provider;
  label: string;
  kind: string;
  generation: number;
  state: GrantState;
  /** The state a suspension keeps, and resume restores. */
  prior: GrantState | null;
  binding: string | null;
  /** Null in a deletion tombstone. */
  secrets: Secrets | null;
  expiresAt: number | null;
  lastRefresh: number | null;
  /** The refresh attempt that persisted `refresh-ambiguous`; only it may publish. */
  attempt: string | null;
  backoff: { until: number; failures: number } | null;
  /** Route IDs whose signed `fixtures.forceRefreshOnce` was consumed (S §9 step 5). Kept across delete and re-import. */
  forced: string[];
  erasureCheckedAt: number | null;
}

interface Entry {
  grant: Grant;
  inflight: Promise<void> | null;
}

const STATES: readonly GrantState[] = ["pending", "active", "refresh-ambiguous", "needs-sign-in", "vendor-refused", "suspended", "deleted"];
const GRANT_KEYS = ["v", "provider", "label", "kind", "generation", "state", "prior", "binding", "secrets", "expiresAt", "lastRefresh", "attempt", "backoff", "forced", "erasureCheckedAt"];
const DAY_MS = 86_400_000;
/** The longest life an imported or refreshed credential may claim: a one-year setup token plus slack. */
const MAX_LIFE_MS = 400 * DAY_MS;
/** Durable backoff after a refresh that rotated nothing: 30 s doubling per consecutive failure, at most an hour. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 3_600_000;
/** Spellings of another kind's key: never stored as a bearer. Setup and credit keys are checked positively instead. */
const FOREIGN_PREFIXES = ["sk-ant-", "sk-proj-", "sk-svcacct-", "sk-admin-", "xai-", "AIza"];
const ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;

/**
 * Whether a refresh reply that omits `refresh_token` keeps the old one (S §4.3 step 2), per provider:
 * - openai: no. Codex refresh tokens rotate on use; a successor without one is not the CLI's protocol, so the outcome is unknown.
 * - grok: yes. The pinned Grok source keeps the previous refresh token when none is rotated.
 * - antigravity: yes. Google's token endpoint normally returns no new refresh token on refresh.
 * Anthropic and Meta grants have no refresh.
 */
const KEEPS_OMITTED_REFRESH: Record<Provider, boolean> = { anthropic: false, openai: false, grok: true, meta: false, antigravity: true };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const needsOwner = (why = "The login needs the owner."): Refusal => new Refusal(503, "credential_needs_owner", why);
const invalid = (why: string): never => {
  throw new Refusal(400, "invalid_request", why);
};

/** An object with exactly these keys (optional ones may be absent). The upload's values are never echoed. */
function exact(value: unknown, what: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isObject(value)) return invalid(`${what} must be an object.`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) invalid(`${what} has a field this kind does not take.`);
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(`${what} is missing a required field.`);
  return value;
}
function secret(value: unknown, what: string): string {
  if (typeof value !== "string") return invalid(`${what} must be a string.`);
  try {
    checkSecrets([value]);
  } catch {
    invalid(`${what} must be 16-16384 printable ASCII characters.`);
  }
  return value;
}
function bearerSecret(value: unknown, what: string): string {
  const s = secret(value, what);
  if (FOREIGN_PREFIXES.some((p) => s.startsWith(p))) invalid(`${what} is spelled like another kind of key.`);
  return s;
}
function time(value: unknown, what: string): number {
  const ms = typeof value === "string" && ISO.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : invalid(`${what} must be an RFC 3339 time.`);
}

/** The claims of an unverified JWT (the Codex access token), or null when it is not one. */
function jwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return null;
  try {
    const claims = parseStrictJson(Buffer.from(parts[1]!, "base64url"), { maxBytes: 16384, maxDepth: 8 });
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}
/** The ChatGPT account an access token names, if it names one. */
const chatgptAccount = (claims: Record<string, unknown>): unknown => {
  const auth = claims["https://api.openai.com/auth"];
  return isObject(auth) ? auth.chatgpt_account_id : undefined;
};

interface Imported {
  secrets: Secrets;
  expiresAt: number | null;
  binding: string | null;
}
const bindingOf = (fields: Record<string, unknown>): string => sha256(canonical(fields));

/** S §4.1: validate one upload for its kind, keep only the fields dispatch and refresh need, discard everything else. */
function importMaterial(provider: Provider, kind: string, material: unknown, refresh: Refresh | null, now: number): Imported {
  const none: Secrets = { bearer: null, refresh: null, apiKey: null, accountId: null };
  const future = (ms: number, what: string): number => (ms > now && ms - now <= MAX_LIFE_MS ? ms : invalid(`${what} must be in the future and within 400 days.`));
  const pinned = (): Refresh => refresh ?? invalid("The policy has no refresh registration for this renewable login.");
  switch (kind) {
    case "setup": {
      // One-year `claude setup-token` output: an OAuth token, never an API key or another vendor's key.
      const m = exact(material, "material", ["token", "expiresAt"]);
      const token = secret(m.token, "token");
      if (!/^sk-ant-oat[0-9]{2}-/.test(token)) invalid("token is not a Claude setup token.");
      return { secrets: { ...none, bearer: token }, expiresAt: future(time(m.expiresAt, "expiresAt"), "expiresAt"), binding: null };
    }
    case "credit": {
      const m = exact(material, "material", ["apiKey"]);
      const key = secret(m.apiKey, "apiKey");
      if (!/^sk-ant-api[0-9]{2}-/.test(key)) invalid("apiKey is not an Anthropic workspace API key.");
      return { secrets: { ...none, apiKey: key }, expiresAt: null, binding: null };
    }
    case "chatgpt": {
      // Genuine Codex `CODEX_HOME/auth.json`. The ID token and its profile (email, names) are dropped unread.
      const r = pinned();
      const m = exact(material, "material", ["tokens"], ["OPENAI_API_KEY", "last_refresh", "auth_mode"]);
      if (m.OPENAI_API_KEY !== undefined && m.OPENAI_API_KEY !== null) invalid("The file also holds an API key: provenance is ambiguous.");
      if (m.auth_mode !== undefined && m.auth_mode !== "chatgpt") invalid("The file is not a ChatGPT login.");
      const t = exact(m.tokens, "tokens", ["access_token", "refresh_token"], ["id_token", "account_id"]);
      const access = bearerSecret(t.access_token, "access_token");
      const claims = jwtClaims(access) ?? invalid("access_token is not a JWT.");
      if (claims.iss !== r.issuer) invalid("access_token was issued by another issuer than the policy's registration.");
      if (claims.client_id !== r.clientId) invalid("access_token belongs to another client than the policy's registration.");
      const exp = claims.exp;
      if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0) invalid("access_token has no expiry.");
      const claimed = chatgptAccount(claims);
      if (claimed !== undefined && (typeof claimed !== "string" || !ACCOUNT.test(claimed))) invalid("access_token names a malformed account.");
      if (t.account_id !== undefined && (typeof t.account_id !== "string" || !ACCOUNT.test(t.account_id))) invalid("account_id is malformed.");
      if (claimed !== undefined && t.account_id !== undefined && claimed !== t.account_id) invalid("account_id is not the account the access token names.");
      const accountId = (t.account_id ?? claimed ?? invalid("The file names no ChatGPT account.")) as string;
      const expiresAt = (exp as number) * 1000;
      if (expiresAt - now > MAX_LIFE_MS) invalid("access_token claims too long a life.");
      return {
        secrets: { ...none, bearer: access, refresh: bearerSecret(t.refresh_token, "refresh_token"), accountId },
        expiresAt, binding: bindingOf({ provider, kind, issuer: r.issuer, clientId: r.clientId, account: accountId }),
      };
    }
    case "grok-session": {
      // `GROK_HOME/auth.json` session record; the exact native shape is [U]: the owner transfers these named fields only.
      const r = pinned();
      const m = exact(material, "material", ["access_token", "refresh_token", "expires_at", "issuer", "client_id"], ["token_type", "principal"]);
      if (m.issuer !== r.issuer) invalid("issuer is not the policy's registration.");
      if (m.client_id !== r.clientId) invalid("client_id is not the policy's registration.");
      if (m.token_type !== undefined && (typeof m.token_type !== "string" || m.token_type.toLowerCase() !== "bearer")) invalid("token_type must be Bearer.");
      if (m.principal !== undefined && (typeof m.principal !== "string" || !ACCOUNT.test(m.principal))) invalid("principal is malformed.");
      return {
        secrets: { ...none, bearer: bearerSecret(m.access_token, "access_token"), refresh: bearerSecret(m.refresh_token, "refresh_token") },
        expiresAt: time(m.expires_at, "expires_at"),
        binding: bindingOf({ provider, kind, issuer: r.issuer, clientId: r.clientId, principal: m.principal ?? null }),
      };
    }
    case "muse-subscription": {
      // Only the onboarding subscription key; a dashboard key bills pay-as-you-go, so the owner states which this is.
      const m = exact(material, "material", ["key", "source"]);
      if (m.source !== "onboarding") invalid("source must be onboarding: only the subscription key is accepted.");
      return { secrets: { ...none, bearer: bearerSecret(m.key, "key") }, expiresAt: null, binding: null };
    }
    case "agy-oauth": {
      // The `antigravity-oauth-token` file. Its client is the policy's registration: the file names none.
      const r = pinned();
      const m = exact(material, "material", ["token", "auth_method"]);
      const t = exact(m.token, "token", ["access_token", "token_type", "refresh_token", "expiry"]);
      if (typeof t.token_type !== "string" || t.token_type.toLowerCase() !== "bearer") invalid("token_type must be Bearer.");
      if (typeof m.auth_method !== "string" || !/^[a-z_-]{1,32}$/.test(m.auth_method)) invalid("auth_method is malformed.");
      return {
        secrets: { ...none, bearer: bearerSecret(t.access_token, "access_token"), refresh: bearerSecret(t.refresh_token, "refresh_token") },
        expiresAt: time(t.expiry, "expiry"),
        binding: bindingOf({ provider, kind, issuer: r.issuer, clientId: r.clientId, authMethod: m.auth_method }),
      };
    }
    default:
      return invalid("Unknown grant kind.");
  }
}

/** S §4.1 last paragraph: the owner's erasure attestation, every fact explicitly true, and when it was checked. */
function erasure(value: unknown, now: number): number {
  const facts = ["provisioningFilesAbsent", "keyringEntriesAbsent", "noOtherRefresher", "freshCheckFoundNoLogin"];
  const e = exact(value, "erasure", [...facts, "checkedAt"]);
  for (const fact of facts) if (e[fact] !== true) invalid("Every erasure fact must be attested true before activation.");
  const at = time(e.checkedAt, "checkedAt");
  return at <= now ? at : invalid("checkedAt is in the future.");
}

/**
 * A refresh reply's successor, validated against the grant's binding, or null when it is not one (the outcome is then unknown).
 * Unused fields (scope, id_token, profile) are discarded.
 */
function successor(provider: Provider, kind: string, body: Buffer, old: Secrets, r: Refresh, now: number): { secrets: Secrets; expiresAt: number } | null {
  let reply: unknown;
  try {
    reply = parseStrictJson(body, { maxBytes: body.length, maxDepth: 16 });
  } catch {
    return null;
  }
  if (!isObject(reply) || typeof reply.access_token !== "string") return null;
  try {
    checkSecrets([reply.access_token]);
    if (typeof reply.refresh_token === "string") checkSecrets([reply.refresh_token]);
  } catch {
    return null;
  }
  if (reply.token_type !== undefined && (typeof reply.token_type !== "string" || reply.token_type.toLowerCase() !== "bearer")) return null;
  let refresh: string;
  if (typeof reply.refresh_token === "string") refresh = reply.refresh_token;
  else if (reply.refresh_token === undefined && KEEPS_OMITTED_REFRESH[provider] && old.refresh !== null) refresh = old.refresh;
  else return null;
  let expiresAt: number;
  if (kind === "chatgpt") {
    const claims = jwtClaims(reply.access_token);
    if (!claims || claims.iss !== r.issuer || claims.client_id !== r.clientId) return null;
    const account = chatgptAccount(claims);
    if (account !== undefined && account !== old.accountId) return null;
    if (typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp)) return null;
    expiresAt = claims.exp * 1000;
  } else {
    const s = reply.expires_in;
    if (typeof s !== "number" || !Number.isSafeInteger(s) || s <= 0) return null;
    expiresAt = now + s * 1000;
  }
  if (expiresAt <= now || expiresAt - now > MAX_LIFE_MS) return null;
  return { secrets: { ...old, bearer: reply.access_token, refresh }, expiresAt };
}

/** How a refresh reply ends (S §4.3 step 3). */
function classify(reply: RefreshReply): "reply" | "backoff" | "sign-in" | "unknown" {
  if (reply.error === "unsent" && !reply.sent) return "backoff";
  if (reply.error !== null || reply.status === null) return "unknown";
  if (reply.status >= 200 && reply.status < 300) return "reply";
  if (reply.status === 429) return "backoff";
  if (reply.status >= 400 && reply.status < 500) {
    let error: unknown;
    try {
      const body = reply.body ? parseStrictJson(reply.body, { maxBytes: reply.body.length, maxDepth: 8 }) : null;
      error = isObject(body) ? body.error : undefined;
    } catch {
      // Not JSON: a refusal that names no OAuth error.
    }
    return error === "invalid_grant" || error === "invalid_client" ? "sign-in" : "backoff";
  }
  return "unknown";
}

function serialize(g: Grant): string {
  return `${JSON.stringify({
    v: 1, provider: g.provider, label: g.label, kind: g.kind, generation: g.generation, state: g.state, prior: g.prior, binding: g.binding,
    secrets: g.secrets, expiresAt: iso(g.expiresAt), lastRefresh: iso(g.lastRefresh), attempt: g.attempt,
    backoff: g.backoff ? { until: iso(g.backoff.until), failures: g.backoff.failures } : null, forced: g.forced, erasureCheckedAt: iso(g.erasureCheckedAt),
  })}\n`;
}

/** Read one grant file back, refusing anything that is not exactly what `serialize` writes for this tuple. */
function parseGrant(bytes: Buffer, provider: Provider, label: string, kind: string, file: string): Grant {
  const bad = (why: string): never => {
    throw new Error(`${file}: ${why}`);
  };
  let v: unknown;
  try {
    v = parseStrictJson(bytes, { maxBytes: 131072, maxDepth: 4 });
  } catch {
    return bad("is not strict JSON");
  }
  if (!isObject(v) || Object.keys(v).length !== GRANT_KEYS.length || !GRANT_KEYS.every((k) => Object.hasOwn(v, k))) return bad("has the wrong fields");
  if (v.v !== 1 || v.provider !== provider || v.label !== label) bad("is not this grant's file");
  if (v.kind !== kind) bad(`holds a ${String(v.kind)} login but the policy lists ${kind}: delete and re-import`);
  const when = (x: unknown): number | null => (x === null ? null : typeof x === "string" && ISO.test(x) ? Date.parse(x) : bad("has a malformed time"));
  const state = STATES.includes(v.state as GrantState) ? (v.state as GrantState) : bad("has an unknown state");
  const prior = v.prior === null ? null : STATES.includes(v.prior as GrantState) && v.prior !== "suspended" ? (v.prior as GrantState) : bad("has an unknown prior state");
  if ((state === "suspended") !== (prior !== null)) bad("has a prior state outside a suspension");
  if (!Number.isSafeInteger(v.generation) || (v.generation as number) < 1) bad("has a malformed generation");
  let secrets: Secrets | null = null;
  if (v.secrets !== null) {
    const s = v.secrets;
    if (!isObject(s) || Object.keys(s).sort().join(",") !== "accountId,apiKey,bearer,refresh") return bad("has malformed secrets");
    for (const k of ["bearer", "refresh", "apiKey"] as const) if (s[k] !== null && (typeof s[k] !== "string" || !secretOk(s[k] as string))) bad("has a malformed secret");
    if (s.accountId !== null && (typeof s.accountId !== "string" || !ACCOUNT.test(s.accountId))) bad("has a malformed account");
    secrets = s as unknown as Secrets;
  }
  if ((state === "deleted") !== (secrets === null)) bad("holds secrets in a tombstone, or none outside one");
  const b = v.backoff;
  const backoff = b === null ? null : isObject(b) && Number.isSafeInteger(b.failures) && (b.failures as number) > 0 ? { until: when(b.until) ?? bad("has a malformed backoff"), failures: b.failures as number } : bad("has a malformed backoff");
  if (!Array.isArray(v.forced) || !v.forced.every((f) => typeof f === "string")) bad("has malformed fixtures");
  if (v.binding !== null && (typeof v.binding !== "string" || !/^[0-9a-f]{64}$/.test(v.binding))) bad("has a malformed binding");
  if (v.attempt !== null && (typeof v.attempt !== "string" || !/^c[0-9a-f]{16}$/.test(v.attempt))) bad("has a malformed attempt");
  return {
    provider, label, kind, generation: v.generation as number, state, prior, binding: v.binding as string | null, secrets,
    expiresAt: when(v.expiresAt), lastRefresh: when(v.lastRefresh), attempt: v.attempt as string | null, backoff, forced: v.forced as string[],
    erasureCheckedAt: when(v.erasureCheckedAt),
  };
}
const secretOk = (s: string): boolean => {
  try {
    checkSecrets([s]);
    return true;
  } catch {
    return false;
  }
};

/** Wait for `p`, but let this caller leave when its signal aborts; `p` itself carries on. */
function raced<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (value) => (signal.removeEventListener("abort", onAbort), resolve(value)),
      (error: unknown) => (signal.removeEventListener("abort", onAbort), reject(error)),
    );
  });
}

export class GrantStore {
  #blocked = false;
  /** An uncertain or unrecorded loosening happened: the gateway refuses service until the owner recovers (S §8.1). */
  get blocked(): boolean {
    return this.#blocked;
  }

  /**
   * Startup: an owner loosening (import, activate, resume) whose accept line has no end, while the grant file already holds that
   * looser generation, is unfinished loosening: refuse to start until the owner recovers (S §8.1). An accept whose file kept
   * the older generation never loosened anything and is ignored.
   */
  assertNoUnfinishedLoosening(records: Iterable<{ record: ParsedRecord }>): void {
    const open = new Map<string, { provider: string; label: string; generation: number; action: string }>();
    for (const { record } of records) {
      if (record.kind !== "credential" || typeof record.id !== "string") continue;
      if (record.event === "accept" && ["import", "activate", "resume"].includes(String(record.action))) open.set(record.id, { provider: String(record.provider), label: String(record.label), generation: Number(record.generation), action: String(record.action) });
      else if (record.event === "end") {
        open.delete(record.id);
        // A later custody operation on the same grant that completed supersedes an older unpaired loosening: the owner's
        // documented recovery (delete, re-import, activate) ends the refusal (N3-2).
        if (record.result === "ok") for (const [id, o] of open) if (o.provider === record.provider && o.label === record.label) open.delete(id);
      }
    }
    for (const o of open.values()) {
      const g = this.#entries.get(`${o.provider}--${o.label}`)?.grant;
      if (g && g.generation === o.generation) throw new Error(`the ${o.action} of ${o.provider}/${o.label} (generation ${o.generation}) reached the grant file but its completion was never recorded: check the grant, then delete and re-import it`);
    }
  }
  readonly #policy: GatewayPolicy;
  readonly #o: GrantStoreOptions;
  readonly #fs: FsOps;
  readonly #grantsDir: string;
  readonly #observedDir: string;
  readonly #entries = new Map<string, Entry>();
  /** The highest generation handed out per grant: a failed write never lets a later one reuse it. */
  readonly #top = new Map<string, number>();
  readonly #observed = new Map<Provider, string>();

  private constructor(stateDir: string, policy: GatewayPolicy, o: GrantStoreOptions) {
    this.#policy = policy;
    this.#o = o;
    this.#fs = o.fs ?? realFs;
    this.#grantsDir = path.join(stateDir, "grants");
    this.#observedDir = path.join(stateDir, "observed");
  }

  /** Load every grant file the policy lists and the proven User-Agents. Reads only: no vendor call, no timer. */
  static open(stateDir: string, policy: GatewayPolicy, o: GrantStoreOptions): GrantStore {
    const store = new GrantStore(stateDir, policy, o);
    store.#load();
    return store;
  }

  #load(): void {
    const posix = process.platform !== "win32";
    for (const dir of [this.#grantsDir, this.#observedDir]) {
      const st = this.#fs.stat(dir);
      if (!st?.isDirectory()) throw new Error(`${dir} is missing: initialize the state directory offline first`);
      if (posix && (st.mode & 0o777) !== 0o700) throw new Error(`${dir} has mode ${(st.mode & 0o777).toString(8)}, not 700`);
    }
    for (const config of this.#policy.providers.values()) {
      for (const { label, kind } of config.credentials) {
        const file = this.#file(config.provider, label);
        const st = this.#fs.stat(file);
        if (!st) continue;
        if (!st.isFile()) throw new Error(`${file} is not a file`);
        if (posix && (st.mode & 0o777) !== 0o600) throw new Error(`${file} has mode ${(st.mode & 0o777).toString(8)}, not 600`);
        const grant = parseGrant(this.#fs.readFile(file), config.provider, label, kind, file);
        this.#entries.set(this.#key(config.provider, label), { grant, inflight: null });
        this.#top.set(this.#key(config.provider, label), grant.generation);
      }
      const file = path.join(this.#observedDir, `${config.provider}.json`);
      if (!this.#fs.stat(file)) continue;
      let v: unknown;
      try {
        v = parseStrictJson(this.#fs.readFile(file), { maxBytes: 2048, maxDepth: 2 });
      } catch {
        throw new Error(`${file} is not strict JSON`);
      }
      if (!isObject(v) || Object.keys(v).sort().join(",") !== "userAgent,v" || v.v !== 1 || typeof v.userAgent !== "string") throw new Error(`${file} must be {"v":1,"userAgent":"..."}`);
      // A string the current policy no longer signs is not proof any more.
      if (this.#proven(config.provider).includes(v.userAgent)) this.#observed.set(config.provider, v.userAgent);
    }
  }

  #key = (provider: Provider, label: string): string => `${provider}--${label}`;
  #file = (provider: Provider, label: string): string => path.join(this.#grantsDir, `${this.#key(provider, label)}.json`);
  #config(provider: Provider): ProviderConfig | null {
    return this.#policy.providers.get(provider) ?? null;
  }
  #listed(provider: Provider, label: string): { label: string; kind: string } | null {
    return this.#config(provider)?.credentials.find((c) => c.label === label) ?? null;
  }
  #renewable(g: Grant): boolean {
    return this.#config(g.provider)?.refresh != null && g.secrets?.refresh != null;
  }
  /** The next generation for this grant, taken now whether or not the write that carries it succeeds. */
  #next(provider: Provider, label: string): number {
    const key = this.#key(provider, label);
    const generation = (this.#top.get(key) ?? 0) + 1;
    this.#top.set(key, generation);
    return generation;
  }
  #persist(g: Grant): void {
    writeAtomic(this.#file(g.provider, g.label), serialize(g), { fs: this.#fs, mode: 0o600 });
  }

  catalogue(): CatalogueEntry[] {
    const now = this.#o.now();
    const out: CatalogueEntry[] = [];
    for (const config of this.#policy.providers.values()) {
      for (const { label, kind } of config.credentials) {
        const g = this.#entries.get(this.#key(config.provider, label))?.grant;
        // An active login past its end that cannot renew is shown as needing a sign-in; nothing is written for it.
        const state = !g ? "deleted" : g.state === "active" && !this.#renewable(g) && g.expiresAt !== null && now >= g.expiresAt ? "needs-sign-in" : g.state;
        out.push({ provider: config.provider, label, kind, state, generation: g?.generation ?? 0, expiresAt: iso(g?.expiresAt ?? null), lastRefresh: iso(g?.lastRefresh ?? null), bindingSha256: g?.binding ?? null });
      }
    }
    return out;
  }

  // ---- Owner actions (admin plane) ----

  import(provider: Provider, label: string, material: unknown): { generation: number; state: "pending" } {
    const listed = this.#listed(provider, label) ?? (() => {
      throw new Refusal(404, "not_found", "The policy lists no such login.");
    })();
    const entry = this.#entries.get(this.#key(provider, label));
    if (entry && entry.grant.state !== "deleted") invalid("A grant is already held for this login: delete it first.");
    const got = importMaterial(provider, listed.kind, material, this.#config(provider)!.refresh, this.#o.now());
    const generation = this.#next(provider, label);
    const next: Grant = {
      provider, label, kind: listed.kind, generation, state: "pending", prior: null, binding: got.binding, secrets: got.secrets, expiresAt: got.expiresAt,
      lastRefresh: null, attempt: null, backoff: null, forced: entry?.grant.forced ?? [], erasureCheckedAt: null,
    };
    this.#loosen(next, "import", { grantKind: listed.kind });
    return { generation, state: "pending" };
  }

  activate(provider: Provider, label: string, proof: unknown): { generation: number; state: "active" } {
    const entry = this.#owned(provider, label);
    if (entry.grant.state !== "pending") invalid("Only an imported, not yet active grant can be activated.");
    const checkedAt = erasure(proof, this.#o.now());
    const next: Grant = { ...entry.grant, generation: this.#next(provider, label), state: "active", erasureCheckedAt: checkedAt };
    this.#loosen(next, "activate", { provisioningFilesAbsent: true, keyringEntriesAbsent: true, noOtherRefresher: true, freshCheckFoundNoLogin: true, checkedAt: iso(checkedAt) });
    return { generation: next.generation, state: "active" };
  }

  /** The secret is gone from the file; only a tombstone keeps the generation, so a re-import never reuses one. */
  remove(provider: Provider, label: string): void {
    const entry = this.#owned(provider, label);
    const g = entry.grant;
    this.#tighten({ ...g, generation: this.#next(provider, label), state: "deleted", prior: null, binding: null, secrets: null, expiresAt: null, lastRefresh: null, attempt: null, backoff: null, erasureCheckedAt: null }, "delete", "owner", true);
  }

  suspend(provider: Provider, label: string): void {
    const entry = this.#owned(provider, label);
    if (entry.grant.state === "suspended") return;
    this.#tighten({ ...entry.grant, generation: this.#next(provider, label), state: "suspended", prior: entry.grant.state }, "suspend", "owner", true);
  }

  /** Restores only the state the suspension kept: uncertainty stays uncertainty. */
  resume(provider: Provider, label: string): void {
    const entry = this.#owned(provider, label);
    if (entry.grant.state !== "suspended" || entry.grant.prior === null) invalid("The grant is not suspended.");
    this.#loosen({ ...entry.grant, generation: this.#next(provider, label), state: entry.grant.prior!, prior: null }, "resume", {});
  }

  /** Explicit grant-level suspension, terms refusal or required authentication challenge, on the generation that was used. */
  vendorRefused(provider: Provider, label: string, generation: number): void {
    const entry = this.#entries.get(this.#key(provider, label));
    if (!entry || entry.grant.generation !== generation || entry.grant.state !== "active") return;
    try {
      this.#tighten({ ...entry.grant, generation: this.#next(provider, label), state: "vendor-refused" }, "vendor-refused", "vendor", false);
    } catch {
      // In force in memory; the records and catalogue tell the owner. The call that saw it already ends refused.
    }
  }

  #owned(provider: Provider, label: string): Entry {
    if (!this.#listed(provider, label)) throw new Refusal(404, "not_found", "The policy lists no such login.");
    const entry = this.#entries.get(this.#key(provider, label));
    if (!entry || entry.grant.state === "deleted") throw new Refusal(404, "not_found", "No grant is held for this login.");
    return entry;
  }

  #line(g: Grant, id: string, action: string, actor: string, event: "accept" | "end", fields: Record<string, unknown>): RecordInput {
    return { kind: "credential", event, id, provider: g.provider, label: g.label, generation: g.generation, action, actor, ...fields };
  }

  /** Publish a looser state only once its accept line, file and end line are durable. */
  #loosen(next: Grant, action: string, fields: Record<string, unknown>): void {
    const key = this.#key(next.provider, next.label);
    const entry = this.#entries.get(key);
    // Checked before anything is written: a blocked store takes no new loosening, not even its accept line.
    if (this.#blocked) throw new Refusal(503, "state_unavailable", "An earlier loosening is unfinished: the owner must recover the grant files first.");
    const id = `c${randomBytes(8).toString("hex")}`;
    this.#o.write(this.#line(next, id, action, "owner", "accept", fields));
    try {
      this.#persist(next);
    } catch (error) {
      // An uncertain save may hold the looser state on disk: block service until the owner recovers (S §8.1), and leave the
      // accept unpaired (no end line), so a restart finds the looser generation on disk with no completion and refuses (N3-1).
      if (error instanceof AtomicError && error.uncertain) {
        this.#blocked = true;
        throw new Refusal(503, "state_unavailable", "The grant file may or may not hold the change: restart after checking it.");
      }
      try {
        this.#o.write(this.#line(next, id, action, "owner", "end", { result: "error" }), false);
      } catch {
        // The failure is already being reported.
      }
      throw new Refusal(503, "state_unavailable", error instanceof AtomicError && error.uncertain ? "The grant file may or may not hold the change: restart after checking it." : "The grant file could not be written; nothing changed.");
    }
    try {
      this.#o.write(this.#line(next, id, action, "owner", "end", { result: "ok" }), false);
    } catch (error) {
      // The file is looser but its completion is not recorded: an unfinished loosening.
      this.#blocked = true;
      throw error;
    }
    if (entry) {
      entry.grant = next;
      entry.inflight = null;
    } else this.#entries.set(key, { grant: next, inflight: null });
  }

  /** Apply a stricter state in memory at once, then try to make it durable; `report` throws when it is not. */
  #tighten(next: Grant, action: string, actor: string, report: boolean): void {
    const entry = this.#entries.get(this.#key(next.provider, next.label))!;
    entry.grant = next;
    const id = `c${randomBytes(8).toString("hex")}`;
    let durable = true;
    const attempt = (step: () => void): void => {
      try {
        step();
      } catch {
        durable = false;
      }
    };
    attempt(() => this.#o.write(this.#line(next, id, action, actor, "accept", {}), false));
    attempt(() => this.#persist(next));
    attempt(() => this.#o.write(this.#line(next, id, action, actor, "end", { result: durable ? "ok" : "error" }), false));
    if (!durable && report) throw new Refusal(503, "state_unavailable", "The change is in force but could not be made durable.");
  }

  // ---- Dispatch ----

  /** Active and not expired, or renewable now within its lead. */
  usable(provider: Provider, label: string): boolean {
    const g = this.#entries.get(this.#key(provider, label))?.grant;
    if (!g || g.state !== "active" || !g.secrets) return false;
    const now = this.#o.now();
    if (g.expiresAt === null || now < g.expiresAt) return true;
    return this.#renewable(g) && !(g.backoff && now < g.backoff.until);
  }

  /**
   * A lease on current access. Within `leadSeconds` of expiry (or once per signed `forceRefreshOnce` route) the grant is refreshed
   * first; callers arriving meanwhile join that one refresh. An unusable grant refuses with 503 credential_needs_owner.
   */
  async acquire(provider: Provider, label: string, o: { recheck: () => void; signal: AbortSignal; forceRefreshRoute?: string; userAgent: () => string | null }): Promise<GrantLease> {
    let refreshed = false;
    for (;;) {
      o.signal.throwIfAborted();
      const entry = this.#entries.get(this.#key(provider, label));
      if (entry?.inflight) {
        await raced(entry.inflight, o.signal);
        refreshed = true;
        o.recheck();
        continue;
      }
      const g = entry?.grant;
      if (!entry || !g || g.state !== "active" || !g.secrets) throw needsOwner();
      const config = this.#config(provider)!;
      const now = this.#o.now();
      const renewable = this.#renewable(g);
      const lead = renewable ? config.refresh!.leadSeconds * 1000 : 0;
      const forced = renewable && o.forceRefreshRoute !== undefined && this.#forceDue(provider, g, o.forceRefreshRoute) ? o.forceRefreshRoute : null;
      const due = forced !== null || (g.expiresAt !== null && now >= g.expiresAt - lead);
      const backingOff = g.backoff !== null && now < g.backoff.until;
      // One refresh per call at most: a successor that is itself inside the lead is used while it lasts.
      if (!due || !renewable || backingOff || refreshed) {
        if (g.expiresAt !== null && now >= g.expiresAt) throw needsOwner("The login's access has expired and cannot be renewed now.");
        return this.#lease(g);
      }
      o.recheck();
      const tracked: Promise<void> = this.#refresh(entry, forced, o.userAgent).finally(() => {
        if (entry.inflight === tracked) entry.inflight = null;
      });
      entry.inflight = tracked;
      tracked.catch(() => {});
      await raced(tracked, o.signal);
      refreshed = true;
      o.recheck();
    }
  }

  #forceDue(provider: Provider, g: Grant, routeId: string): boolean {
    const route = this.#policy.routes.get(routeId);
    return route?.provider === provider && route.fixtures?.forceRefreshOnce === true && !g.forced.includes(routeId);
  }

  #lease(g: Grant): GrantLease {
    const s = g.secrets!;
    return {
      provider: g.provider, label: g.label, kind: g.kind, generation: g.generation, bearer: s.bearer, apiKey: s.apiKey, accountId: s.accountId,
      secrets: [s.bearer, s.refresh, s.apiKey].filter((x): x is string => x !== null),
    };
  }

  /** The refresh transaction (S §4.3). Resolves once the end line is durable; rejects when this attempt cannot serve anyone. */
  async #refresh(entry: Entry, forced: string | null, userAgent: () => string | null): Promise<void> {
    const g = entry.grant;
    const r = this.#config(g.provider)!.refresh!;
    const old = g.secrets!;
    const url = new URL(r.url);
    const fields = { grant_type: "refresh_token", refresh_token: old.refresh!, client_id: r.clientId };
    const body = Buffer.from(r.encoding === "json" ? JSON.stringify(fields) : new URLSearchParams(fields).toString(), "utf8");
    // No proven CLI User-Agent refuses, whether or not this policy's refresh rows list one: none is ever made up.
    const ua = userAgent();
    if (ua === null) throw needsOwner("No proven CLI User-Agent for this provider: the refresh is not made up.");
    let headers: Record<string, string>;
    try {
      headers = addHeaders(r.add, { authority: url.host, bodyBytes: body.length, lastCliUserAgent: ua });
    } catch (error) {
      if (error instanceof WireRefusal) throw needsOwner("No proven CLI User-Agent for this provider: the refresh is not made up.");
      throw error;
    }
    const id = `c${randomBytes(8).toString("hex")}`;
    const intent: Grant = { ...g, generation: this.#next(g.provider, g.label), state: "refresh-ambiguous", attempt: id, forced: forced ? [...g.forced, forced] : g.forced };
    // 1. Accept, then durable intent (with the consumed fixture), before any byte goes out.
    this.#o.write(this.#line(intent, id, "refresh", "gateway", "accept", forced ? { forced } : {}));
    try {
      this.#persist(intent);
    } catch (error) {
      // Nothing was sent. An uncertain rename may have left the intent on disk: memory takes it too, so the owner recovers.
      if (error instanceof AtomicError && error.uncertain) entry.grant = intent;
      this.#endLine(intent, id, "error", { outcome: "unsent" }, false);
      throw new Refusal(503, "state_unavailable", "The refresh intent could not be made durable, so no refresh was sent.");
    }
    entry.grant = intent;
    // 2. The one POST. It runs to its end even if every caller leaves.
    const reply = await this.#o.refresh(url, { method: "POST", headers, body, timeoutMs: r.timeoutMs, responseBytes: r.responseBytes });
    const now = this.#o.now();
    let outcome = classify(reply);
    const next = outcome === "reply" && reply.body ? successor(g.provider, g.kind, reply.body, old, r, now) : null;
    if (outcome === "reply" && !next) outcome = "unknown";
    const status = reply.status === null ? {} : { status: reply.status };
    // Under the event loop from here on: compare before publishing, and discard a reply an owner action overtook.
    if (entry.grant.generation !== intent.generation || entry.grant.attempt !== id) return this.#endLine(intent, id, "discarded", status, true);
    if (outcome === "unknown") return this.#ambiguous(intent, id, status);
    if (outcome === "sign-in") {
      const signIn: Grant = { ...intent, generation: this.#next(g.provider, g.label), state: "needs-sign-in", attempt: null };
      entry.grant = signIn;
      try {
        this.#persist(signIn);
      } catch {
        // Tighter in memory; the file still says refresh-ambiguous, which is no looser.
      }
      return this.#endLine(signIn, id, "error", { ...status, outcome: "sign-in" }, true);
    }
    // 3. Back to active: with the successor, or unchanged with durable backoff. Published only once the file is durable.
    const failures = (g.backoff?.failures ?? 0) + 1;
    const back: Grant =
      outcome === "reply"
        ? { ...intent, generation: this.#next(g.provider, g.label), state: "active", attempt: null, backoff: null, secrets: next!.secrets, expiresAt: next!.expiresAt, lastRefresh: now }
        : { ...intent, generation: this.#next(g.provider, g.label), state: "active", attempt: null, backoff: { until: now + Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS), failures } };
    try {
      this.#persist(back);
    } catch {
      // An uncertain or failed save: stay refresh-ambiguous, never retried.
      return this.#ambiguous(intent, id, { ...status, outcome: "save-failed" });
    }
    entry.grant = back;
    return this.#endLine(back, id, outcome === "reply" ? "ok" : "error", { ...status, outcome: outcome === "reply" ? "rotated" : reply.sent ? "refused" : "unsent" }, true);
  }

  /** 4. The end line, before any waiter wakes. When it cannot commit, every waiter is refused. */
  /**
   * The refresh ended unknown: the grant stays `refresh-ambiguous`. The owner is told through the record stream (one
   * `credential/notice` line) and the catalogue's state; nothing calls out (S §4.2 "Notify the owner on entry").
   */
  #ambiguous(g: Grant, id: string, fields: Record<string, unknown>): void {
    this.#endLine(g, id, "unknown", fields, true);
    this.#o.write({ kind: "credential", event: "notice", id, provider: g.provider, label: g.label, generation: g.generation, state: "refresh-ambiguous", actor: "gateway" }, false);
  }

  #endLine(g: Grant, id: string, result: string, fields: Record<string, unknown>, rethrow: boolean): void {
    try {
      this.#o.write(this.#line(g, id, "refresh", "gateway", "end", { result, ...fields }), false);
    } catch (error) {
      if (rethrow) throw error;
    }
  }

  /** S §7.2(c): usable current access without any refresh, else null. */
  currentWithoutRefresh(provider: Provider, label: string): GrantLease | null {
    const entry = this.#entries.get(this.#key(provider, label));
    const g = entry?.grant;
    if (!entry || !g || entry.inflight || g.state !== "active" || !g.secrets) return null;
    if (g.expiresAt !== null && this.#o.now() >= g.expiresAt) return null;
    return this.#lease(g);
  }

  // ---- User-Agent (S §4.3 bold rule) ----

  /** The strings the owner signed for this provider: qualified records, and in a qualification deployment the route fixtures. */
  #proven(provider: Provider): string[] {
    const fixtures: string[] = [];
    const qualified: string[] = [];
    for (const route of this.#policy.routes.values()) {
      if (route.provider !== provider) continue;
      if (this.#policy.qualifyIssuer !== null && route.fixtures?.qualificationUserAgent !== undefined) fixtures.push(route.fixtures.qualificationUserAgent);
      if (route.qualified?.userAgent !== undefined) qualified.push(route.qualified.userAgent);
    }
    return [...fixtures, ...qualified];
  }

  /**
   * Keep a genuine CLI's User-Agent only if it is byte-equal to a signed string; anything else is ignored. Observations are applied
   * in arrival order and persisted only when the value changes. A failed write keeps it in memory: either value is one the owner
   * signed, so a restart that falls back to the previous one loses nothing that matters.
   */
  observeUserAgent(provider: Provider, value: string): void {
    if (this.#observed.get(provider) === value || !this.#proven(provider).includes(value)) return;
    this.#observed.set(provider, value);
    try {
      writeAtomic(path.join(this.#observedDir, `${provider}.json`), `${JSON.stringify({ v: 1, userAgent: value })}\n`, { fs: this.#fs, mode: 0o600 });
    } catch {
      // See above.
    }
  }

  /** The last proven observation, else the string recorded at qualification, else null (the caller refuses). */
  userAgent(provider: Provider): string | null {
    return this.#observed.get(provider) ?? this.#proven(provider)[0] ?? null;
  }
}
