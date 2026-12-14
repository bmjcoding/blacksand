// Git custody (addendum v2 §4 "Git smart HTTP", the owner's decision of 2026-12-13: the gateway holds the GitHub App private key
// and mints installation tokens on demand; manual import is rejected). `git.ts` asks `GitCustody.token(...)` for a token scoped to
// one repository and one permission; the admin routes import, delete and list labels.
//
// The gateway holds an App private key per label (private 0600 state, S §4) and, only when a live, authorized Git request needs a
// token, makes one signed `POST /app/installations/:id/access_tokens` at the App's pinned API origin. No timers, probes,
// redirects, retries or revoke calls. The reply is used only when it names exactly the one repository (id and canonical full
// name), exactly the asked permission plus `metadata:read`, and an expiry within the hour (with 60 s skew headroom, as the broker
// had it). Tokens are cached in memory per label generation, repository and permission until expiry minus the App's lead, and
// concurrent requests share one mint. A deletion bumps the generation: cached and in-flight results of the old generation are
// discarded.
// Where its protection ends: a key that parses as RSA is accepted at import; only the first mint proves it belongs to the App (a
// 401 there marks the label needs-owner). The token is a bearer secret held in memory until its expiry.

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { realFs, writeAtomic, type FsOps } from "./atomic.ts";
import { Refusal } from "./http.ts";
import { parseStrictJson } from "./json.ts";

export type GitPermission = "read" | "write";

export interface GitApp {
  appId: number;
  installationId: number;
  /** `https://<authority>`, pinned in network policy and excluded from CONNECT and fetch. */
  apiOrigin: string;
  refreshLeadSeconds: number;
}

export interface GitRepository {
  /** The policy key, `gh/<owner>/<name>`. */
  key: string;
  id: number;
  /** Canonical lowercase `<owner>/<name>` the mint reply must name. */
  fullName: string;
  label: string;
}

/** One HTTPS POST to the App's pinned API origin (the gateway's checked transport in production, a stub in tests). */
export type MintPost = (url: URL, headers: Record<string, string>, body: string, signal: AbortSignal) => Promise<{ status: number; body: Buffer }>;

export interface CustodyEvent {
  event: "import" | "delete" | "mint";
  label: string;
  generation: number;
  result: "ok" | "refused" | "failed";
  repo?: string;
  permission?: GitPermission;
  status?: number;
}

/** What a label looks like to the owner: never key material or a token. */
export interface LabelView {
  label: string;
  generation: number;
  state: "missing" | "active" | "needs-owner";
  cached: { repo: string; permission: GitPermission; expiresAt: string }[];
}

export interface GitCustody {
  /** A token for `repo` with `permission`, or 503 `credential_needs_owner`. `live()` is rechecked before the mint and after it. */
  token(repo: GitRepository, permission: GitPermission, o: { signal: AbortSignal; live: () => void }): Promise<string>;
  import(label: string, body: unknown): LabelView;
  delete(label: string): LabelView;
  list(): LabelView[];
}

const TOKEN_PATTERN = /^[\x21-\x7e]{1,1024}$/;
const API_VERSION = "2026-03-10";
const MAX_REPLY_BYTES = 65_536;
/** GitHub accepts an App JWT that expires at most 10 minutes ahead; `iat` backdated a minute for clock drift. */
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 540;
/** An installation token lives one hour; 60 s headroom for clock skew (`B/github.ts:20`). */
export const TOKEN_MAX_S = 3_660;
const STORE_VERSION = 1;
const LABEL = /^[a-z][a-z0-9-]{0,30}$/;

const needsOwner = (why: string): Refusal => new Refusal(503, "credential_needs_owner", why);

/** The App JWT: `{alg: RS256, typ: JWT}`, claims `{iat: now - 60, exp: now + 540, iss: appId}`. */
export function appJwt(appId: number, key: KeyObject, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - JWT_BACKDATE_S, exp: now + JWT_LIFETIME_S, iss: appId })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
}

/**
 * Check a mint reply for one repository and one permission. Returns the token and its expiry in ms, or the reason it is refused
 * (never the token or the body).
 */
export function checkMintReply(body: unknown, repo: GitRepository, permission: GitPermission, nowMs: number, leadSeconds: number): { token: string; expiresAtMs: number } | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "the reply is not an object";
  const r = body as Record<string, unknown>;
  if (typeof r.token !== "string" || !TOKEN_PATTERN.test(r.token)) return "the reply has no usable token";
  if (typeof r.expires_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(r.expires_at)) return "the reply has no usable expiry";
  const repositories = Array.isArray(r.repositories) ? r.repositories : null;
  const only = repositories?.length === 1 ? (repositories[0] as Record<string, unknown> | null) : null;
  if (!only || only.id !== repo.id) return "it is not scoped to exactly the one repository asked for";
  if (typeof only.full_name !== "string" || only.full_name.toLowerCase() !== repo.fullName) return "the repository id does not name the reviewed repository";
  const granted = r.permissions;
  if (typeof granted !== "object" || granted === null || Array.isArray(granted)) return "the reply lists no permissions";
  const want: Record<string, string> = { contents: permission, metadata: "read" };
  const entries = Object.entries(granted as Record<string, unknown>);
  if (entries.length !== 2 || entries.some(([name, level]) => want[name] !== level)) return "its permissions are not exactly the ones asked for";
  const expiresAtMs = Date.parse(r.expires_at);
  const left = (expiresAtMs - nowMs) / 1000;
  if (!(left > leadSeconds && left <= TOKEN_MAX_S)) return "its expiry is not within the next hour";
  return { token: r.token, expiresAtMs };
}

interface Label {
  generation: number;
  key: KeyObject | null;
  needsOwner: boolean;
}

interface Cached {
  generation: number;
  token: string;
  expiresAtMs: number;
  leadMs: number;
  repo: string;
  permission: GitPermission;
}

export interface AppCustodyOptions {
  /** Private 0700 directory for `<label>.json` (0600), inside the gateway's state. */
  dir: string;
  apps: ReadonlyMap<string, GitApp>;
  post: MintPost;
  now: () => number;
  audit: (event: CustodyEvent) => void;
  fs?: FsOps;
}

/** On-demand minting from a GitHub App private key per label (the built custody choice). */
export class AppMintCustody implements GitCustody {
  readonly #o: AppCustodyOptions;
  readonly #fs: FsOps;
  readonly #labels = new Map<string, Label>();
  readonly #cache = new Map<string, Cached>();
  readonly #pending = new Map<string, Promise<Cached>>();

  constructor(o: AppCustodyOptions) {
    this.#o = o;
    this.#fs = o.fs ?? realFs;
    for (const label of o.apps.keys()) this.#labels.set(label, this.#load(label));
  }

  #file(label: string): string {
    return path.join(this.#o.dir, `${label}.json`);
  }

  /** A label's stored state: absent, a key, or a deletion tombstone that keeps the generation monotonic across restarts. */
  #load(label: string): Label {
    const file = this.#file(label);
    if (!fs.existsSync(file)) return { generation: 0, key: null, needsOwner: false };
    const st = fs.statSync(file);
    if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) throw new Error(`${file} has mode ${(st.mode & 0o777).toString(8)}, not 600`);
    const v = parseStrictJson(fs.readFileSync(file), { maxBytes: 65_536, maxDepth: 1 }) as Record<string, unknown>;
    const keys = Object.keys(v).sort().join(",");
    if (v.v !== STORE_VERSION || v.label !== label || !Number.isSafeInteger(v.generation) || (v.generation as number) < 1) throw new Error(`${file} is not a Git credential of this version`);
    if (keys === "generation,label,v") return { generation: v.generation as number, key: null, needsOwner: false };
    if (keys !== "generation,label,privateKeyPem,v" || typeof v.privateKeyPem !== "string") throw new Error(`${file} is not a Git credential of this version`);
    return { generation: v.generation as number, key: rsaKey(v.privateKeyPem), needsOwner: false };
  }

  #label(label: string): Label {
    if (!LABEL.test(label) || !this.#o.apps.has(label)) throw new Refusal(404, "not_found", "No Git App has that label.");
    return this.#labels.get(label)!;
  }

  import(label: string, body: unknown): LabelView {
    const current = this.#label(label);
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).join(",") !== "privateKeyPem" || typeof (body as { privateKeyPem: unknown }).privateKeyPem !== "string") {
      throw new Refusal(400, "invalid_request", "The body must be exactly {\"privateKeyPem\": \"…\"}.");
    }
    const pem = (body as { privateKeyPem: string }).privateKeyPem;
    let key: KeyObject;
    try {
      key = rsaKey(pem);
    } catch {
      throw new Refusal(400, "invalid_request", "The key is not an RSA private key.");
    }
    const generation = current.generation + 1;
    // Audited before the key is stored or used (a loosening, round 1 N13): no record, no import.
    try {
      this.#o.audit({ event: "import", label, generation, result: "ok" });
    } catch {
      throw new Refusal(503, "records_unavailable", "The import could not be recorded, so the key was not stored.");
    }
    try {
      writeAtomic(this.#file(label), `${JSON.stringify({ v: STORE_VERSION, label, generation, privateKeyPem: pem })}\n`, { fs: this.#fs, mode: 0o600 });
    } catch {
      try {
        this.#o.audit({ event: "import", label, generation, result: "failed" });
      } catch {
        // The import record stands; the key is not active either way.
      }
      throw new Refusal(503, "state_unavailable", "The key could not be stored.");
    }
    this.#labels.set(label, { generation, key, needsOwner: false });
    this.#prune(label, generation);
    return this.#view(label);
  }

  delete(label: string): LabelView {
    const current = this.#label(label);
    const generation = current.generation + 1;
    // A tombstone, not an unlink: the next import's generation stays above every cached or pending result of this one.
    writeAtomic(this.#file(label), `${JSON.stringify({ v: STORE_VERSION, label, generation })}\n`, { fs: this.#fs, mode: 0o600 });
    this.#labels.set(label, { generation, key: null, needsOwner: false });
    this.#prune(label, generation);
    this.#o.audit({ event: "delete", label, generation, result: "ok" });
    return this.#view(label);
  }

  /** Drop every cached token of `label` from a generation before `generation`. */
  #prune(label: string, generation: number): void {
    for (const [k, c] of this.#cache) if (k.startsWith(`${label}\0`) && c.generation < generation) this.#cache.delete(k);
  }

  list(): LabelView[] {
    return [...this.#o.apps.keys()].sort().map((label) => this.#view(label));
  }

  #view(label: string): LabelView {
    const l = this.#labels.get(label)!;
    const now = this.#o.now();
    const cached = [...this.#cache.entries()]
      .filter(([k, c]) => k.startsWith(`${label}\0`) && c.generation === l.generation && c.expiresAtMs - c.leadMs > now)
      .map(([, c]) => ({ repo: c.repo, permission: c.permission, expiresAt: new Date(c.expiresAtMs).toISOString() }));
    return { label, generation: l.generation, state: l.key === null ? "missing" : l.needsOwner ? "needs-owner" : "active", cached };
  }

  async token(repo: GitRepository, permission: GitPermission, o: { signal: AbortSignal; live: () => void }): Promise<string> {
    const app = this.#o.apps.get(repo.label);
    const label = this.#labels.get(repo.label);
    if (!app || !label) throw needsOwner("The repository's Git App is not configured.");
    // The label's state first: a missing or needs-owner key serves nothing, cached tokens included (round 1 N13).
    if (label.key === null || label.needsOwner) throw needsOwner("The Git App's key needs the owner.");
    const key = `${repo.label}\0${label.generation}\0${repo.id}\0${permission}`;
    const now = this.#o.now();
    const hit = this.#cache.get(key);
    if (hit && hit.expiresAtMs - hit.leadMs > now) return hit.token;
    o.live();
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.#mint(app, repo, permission, label.generation, label.key).finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    const minted = await abortable(pending, o.signal);
    // The label may have been deleted or replaced while the mint was out: its result belongs to a generation that is gone.
    if (this.#labels.get(repo.label)?.generation !== minted.generation) throw needsOwner("The Git App's key changed during the request.");
    o.live();
    return minted.token;
  }

  async #mint(app: GitApp, repo: GitRepository, permission: GitPermission, generation: number, key: KeyObject): Promise<Cached> {
    const url = new URL(`${app.apiOrigin}/app/installations/${app.installationId}/access_tokens`);
    const body = JSON.stringify({ repository_ids: [repo.id], permissions: { contents: permission } });
    const headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appJwt(app.appId, key, this.#o.now())}`,
      "user-agent": "blacksand-gateway",
      "x-github-api-version": API_VERSION,
      "content-type": "application/json",
    };
    const audit = (result: CustodyEvent["result"], status?: number): void =>
      this.#o.audit({ event: "mint", label: repo.label, generation, result, repo: repo.key, permission, ...(status === undefined ? {} : { status }) });
    let reply: { status: number; body: Buffer };
    try {
      // The mint itself is never cut by the caller's abort: its result is cached for the next request of this generation.
      reply = await this.#o.post(url, headers, body, AbortSignal.timeout(10_000));
    } catch {
      audit("failed");
      throw needsOwner("The forge could not be reached for a token.");
    }
    if (reply.status === 401) {
      const l = this.#labels.get(repo.label);
      if (l?.generation === generation) l.needsOwner = true;
    }
    if (reply.status !== 201 || reply.body.length > MAX_REPLY_BYTES) {
      audit("refused", reply.status);
      throw needsOwner(`The forge refused to mint a token (HTTP ${reply.status}).`);
    }
    let parsed: unknown = null;
    try {
      parsed = parseStrictJson(reply.body, { maxBytes: MAX_REPLY_BYTES, maxDepth: 8 });
    } catch {
      // Refused below as no usable token.
    }
    const checked = checkMintReply(parsed, repo, permission, this.#o.now(), app.refreshLeadSeconds);
    if (typeof checked === "string") {
      audit("refused", reply.status);
      throw needsOwner(`The forge's token was refused: ${checked}.`);
    }
    audit("ok", reply.status);
    const cached: Cached = { generation, token: checked.token, expiresAtMs: checked.expiresAtMs, leadMs: app.refreshLeadSeconds * 1000, repo: repo.key, permission };
    if (this.#labels.get(repo.label)?.generation === generation) this.#cache.set(`${repo.label}\0${generation}\0${repo.id}\0${permission}`, cached);
    return cached;
  }
}

function rsaKey(pem: string): KeyObject {
  const key = createPrivateKey({ key: pem, format: "pem" });
  if (key.asymmetricKeyType !== "rsa") throw new Error("not an RSA key");
  return key;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
      (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
    );
  });
}
