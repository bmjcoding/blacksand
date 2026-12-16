// A loopback stand-in for a vendor host, for the gateway's tests: TLS with the test CA's server certificate (which names the
// pinned vendor hosts), a count of requests per path, and answers each test scripts in order — a JSON reply, a reset before any
// reply byte, a reset after the reply headers are written, or silence. Nothing here reaches a real vendor.
//
// `stubRefresh` is the refresh transport the server builds, over the same checked `exchange` (resolution answered with 127.0.0.1,
// loopback let through only by the test-only `allowLoopback` rule, the test CA trusted), aimed at this stub's port.
import fs from "node:fs";
import type http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { fileURLToPath } from "node:url";

import { type FsOps, realFs } from "../src/atomic.ts";
import { GrantStore, type RefreshTransport } from "../src/grants.ts";
import type { GatewayPolicy } from "../src/policy.ts";
import { RecordsUnavailable, type RecordInput } from "../src/records.ts";
import { exchange, readAll, UpstreamFailure } from "../src/upstream.ts";
import { signer, stateDir, testPolicy, unflushedFs } from "./fixture.ts";

const tls = (name: string): Buffer => fs.readFileSync(fileURLToPath(new URL(`./tls/${name}`, import.meta.url)));
export const TEST_CA = tls("ca.pem");

export type Answer =
  | { type: "json"; status: number; body: unknown; headers?: Record<string, string> }
  /** Destroy the connection once the request has arrived, before any reply byte: a lost reply. */
  | { type: "reset" }
  /** Write the reply status and headers, then destroy the connection. */
  | { type: "reset-after-headers"; status?: number }
  /** Never answer; the connection closes when the stub does. */
  | { type: "silence" };

export interface Seen {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export class StubVendor {
  readonly seen: Seen[] = [];
  /** Called with each request once its body has arrived, before the scripted answer: tests inspect state at "the vendor got it". */
  onRequest: ((seen: Seen) => void) | null = null;
  readonly #server: https.Server;
  readonly #scripts = new Map<string, Answer[]>();
  readonly #sockets = new Set<Socket>();

  private constructor() {
    this.#server = https.createServer({ key: tls("server.key"), cert: tls("server.pem") }, (req, res) => this.#handle(req, res));
    this.#server.on("secureConnection", (socket) => {
      this.#sockets.add(socket);
      socket.on("close", () => this.#sockets.delete(socket));
    });
  }

  static async start(): Promise<StubVendor> {
    const stub = new StubVendor();
    await new Promise<void>((resolve) => stub.#server.listen(0, "127.0.0.1", resolve));
    return stub;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  /** Queue answers for a path, used one per request in order. An unscripted request gets a 404. */
  script(path: string, ...answers: Answer[]): void {
    this.#scripts.set(path, [...(this.#scripts.get(path) ?? []), ...answers]);
  }

  count(path: string): number {
    return this.seen.filter((s) => s.path === path).length;
  }

  get total(): number {
    return this.seen.length;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      this.seen.push(seen);
      this.onRequest?.(seen);
      const answer = this.#scripts.get(seen.path)?.shift() ?? { type: "json", status: 404, body: { error: "not_found" } };
      switch (answer.type) {
        case "json": {
          const text = JSON.stringify(answer.body);
          res.writeHead(answer.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), ...answer.headers });
          res.end(text);
          return;
        }
        case "reset":
          req.socket.destroy();
          return;
        case "reset-after-headers":
          res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
          res.flushHeaders();
          setImmediate(() => req.socket.destroy());
          return;
        case "silence":
          return;
      }
    });
  }
}

/** The server's refresh transport (server.ts), over the checked exchange, aimed at `stub` instead of the pinned host's port 443. */
export function stubRefresh(stub: StubVendor): RefreshTransport {
  const port = String(stub.port); // kept, so a closed stub's port refuses the connection: an unsent request
  return async (url, r) => {
    const target = new URL(url);
    target.port = port;
    try {
      const { response } = await exchange(target, {
        method: "POST", headers: r.headers, body: r.body, ca: TEST_CA, resolve: async () => ["127.0.0.1"],
        rules: { private: false, internalCidrs: [], protectedCidrs: [], allowLoopback: true },
        signal: AbortSignal.timeout(r.timeoutMs), connectMs: r.timeoutMs, totalMs: r.timeoutMs,
      });
      const body = await readAll(response, r.responseBytes, r.timeoutMs).catch(() => undefined);
      if (body === undefined) return { sent: true, status: response.statusCode ?? null, headers: response.headers, body: null, error: "reset" };
      if (body === null) return { sent: true, status: response.statusCode ?? null, headers: response.headers, body: null, error: "too-large" };
      return { sent: true, status: response.statusCode ?? null, headers: response.headers, body, error: null };
    } catch (error) {
      if (error instanceof UpstreamFailure) return { sent: error.stage === "sent", status: null, headers: {}, body: null, error: error.stage === "unsent" ? "unsent" : error.timeout ? "timeout" : "reset" };
      return { sent: true, status: null, headers: {}, body: null, error: "reset" };
    }
  };
}

// ---- Grant fixtures shared by the grant tests ----

/** The pinned User-Agent string the fixture policy signs for every provider's route (a qualification fixture). */
/** The exact User-Agents the pinned CLIs sent in the k3s run (k3s-run.md §10), for the qualification fixtures. */
export const UA = {
  claude: "claude-cli/2.1.346 (external, sdk-cli)",
  codex: "codex_exec/0.177.3 (Ubuntu 26.4.0; aarch64) unknown (codex_exec; 0.177.3)",
  grok: "Cursor-CLI/unknown",
  muse: "muse-build/1.4.28 (non-interactive; linux-aarch64; build 6e0a20b82fdab9e08ea5fa21cb894d1ef1d7e14c)",
  /** agy's userinfo call goes through Go's default client, not agy's own User-Agent (k3s run 2). */
  agyUserinfo: "Go-http-client/1.1",
  agy: "antigravity/cli/1.5.29 (aidev_client; os_type=linux; arch=arm64; cl=1041714785; auth_method=consumer)",
} as const;
/** The Codex string: the grant store's refresh tests use it as the provider's proven User-Agent. */
export const QUALIFIED_UA = UA.codex;
export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_CLIENT = "app_test-client";
export const GROK_ISSUER = "https://auth.x.ai";
export const GROK_CLIENT = "test-grok-client";
export const AGY_CLIENT = "test-agy-client.example.com";

const transport = { host: { source: "authority", reason: "pinned destination" }, "content-length": { source: "bodyBytes", reason: "checked serialization" }, "accept-encoding": { source: "identity", reason: "scannable reply" } };
const refreshAdd = (contentType: string) => ({ ...transport, "content-type": { source: "constant", value: contentType, reason: "token request encoding" }, "user-agent": { source: "lastCliUserAgent", reason: "the cli own user agent" } });
/** A GET side call: no body, so no content-length to rebuild. */
const getRoute = (client: string, path: string, url: string, ua: string) => ({
  route: "qualify", class: "subscription", client, method: "GET", path, url, requestBytes: 1, responseBytes: 1048576,
  pass: ["accept", "user-agent"], betas: [], return: ["content-type"], qualified: null, fixtures: { qualificationUserAgent: ua },
  add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, host: transport.host, "accept-encoding": transport["accept-encoding"] },
});
const sideRoute = (client: string, path: string, url: string, ua: string) => ({ ...route(client, path, url, { qualificationUserAgent: ua }), responseBytes: 1048576 });
const route = (client: string, path: string, url: string, fixtures: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  route: "qualify", class: "subscription", client, method: "POST", path, url, requestBytes: 1048576, responseBytes: 8388608,
  pass: ["content-type", "accept", "user-agent"], betas: [], return: ["content-type"], qualified: null, fixtures,
  add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, ...transport, ...extra },
});

/**
 * The example policy (a qualification deployment) with every provider configured: both Claude logins plus a credit key, Codex
 * (JSON refresh), Grok (form refresh), Muse, and Antigravity (form refresh). `force` sets `forceRefreshOnce` on the Codex route.
 */
export function grantPolicyJson(p: Record<string, any>, o: { force?: boolean } = {}): void {
  p.network.destinations.push(
    ...["chatgpt.com", "auth.openai.com", "cli-chat-proxy.grok.com", "auth.x.ai", "api.meta.ai", "daily-cloudcode-pa.googleapis.com", "aicode.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com"].map((host) => ({ host, port: 443 })),
  );
  const anthropic = p.providers.anthropic;
  anthropic.credentials.push({ label: "credits", kind: "credit" });
  anthropic.creditAcknowledgement = { mode: "api-credit-key", record: "owner-2026-12-12" };
  anthropic.routes.direct = { ...route("sdk", "/anthropic/v1/messages", "https://api.anthropic.com/v1/messages", {}), class: "credit", fixtures: undefined, add: { "x-api-key": { source: "grantApiKey", reason: "credit authentication" }, ...transport } };
  delete anthropic.routes.direct.fixtures;
  p.providers.openai = {
    acknowledgement: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" },
    credentials: [{ label: "main", kind: "chatgpt" }], models: ["demo-codex"], quotaCheck: { enabled: false },
    refresh: { issuer: OPENAI_ISSUER, clientId: OPENAI_CLIENT, url: "https://auth.openai.com/oauth/token", encoding: "json", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536, add: refreshAdd("application/json") },
    routes: {
      "codex-responses": { ...route("codex", "/openai/v1/responses", "https://chatgpt.com/backend-api/codex/responses", { qualificationUserAgent: UA.codex, ...(o.force ? { forceRefreshOnce: true } : {}) }, { "chatgpt-account-id": { source: "grantAccountId", reason: "account selection" } }), maxOutputTokens: 32000 },
      "codex-models": getRoute("codex", "/openai/v1/models?client_version=0.177.3", "https://chatgpt.com/backend-api/codex/models?client_version=0.177.3", UA.codex),
    },
  };
  p.providers.grok = {
    acknowledgement: { mode: "grok-cli-import-refresh-substitution", record: "owner-2026-12-12" },
    credentials: [{ label: "main", kind: "grok-session" }], models: ["demo-grok"], quotaCheck: { enabled: false },
    refresh: { issuer: GROK_ISSUER, clientId: GROK_CLIENT, url: "https://auth.x.ai/oauth2/token", encoding: "form", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536, add: refreshAdd("application/x-www-form-urlencoded") },
    routes: {
      // Grok Build sends `max_output_tokens: null`: the route's signed cap applies (k3s run 2).
      "grok-responses": { ...route("grok", "/grok/v1/responses", "https://cli-chat-proxy.grok.com/v1/responses", { qualificationUserAgent: UA.grok }), maxOutputTokens: 32000 },
      "grok-models": getRoute("grok", "/grok/v1/models", "https://cli-chat-proxy.grok.com/v1/models", UA.grok),
    },
  };
  p.providers.meta = {
    acknowledgement: { mode: "muse-onboarding-key-substitution", record: "owner-prior" },
    credentials: [{ label: "main", kind: "muse-subscription" }], models: ["demo-muse"], quotaCheck: { enabled: false }, refresh: null,
    routes: {
      "muse-responses": route("muse", "/meta/v1/responses", "https://api.meta.ai/v1/responses", { qualificationUserAgent: UA.muse }),
      "muse-models": getRoute("muse", "/muse-code/models", "https://api.meta.ai/muse-code/models", UA.muse),
    },
  };
  p.providers.antigravity = {
    acknowledgement: { mode: "agy-native-custody", record: "owner-prior" },
    credentials: [{ label: "main", kind: "agy-oauth" }], models: ["demo-agy"], quotaCheck: { enabled: false },
    refresh: { issuer: "https://accounts.google.com", clientId: AGY_CLIENT, url: "https://oauth2.googleapis.com/token", encoding: "form", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536, add: refreshAdd("application/x-www-form-urlencoded") },
    routes: {
      "agy-generate": route("agy", "/antigravity/cloudcode/v1internal:streamGenerateContent?alt=sse", "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse", { qualificationUserAgent: UA.agy }),
      // The calls agy made before its first generate in the k3s run (k3s-run.md §10), one row each.
      "agy-userinfo": getRoute("agy", "/antigravity/userinfo", "https://www.googleapis.com/oauth2/v2/userinfo", UA.agyUserinfo),
      // AICode's config read (spec v2 §5.4, the owner's Mac run; not called in k3s run 2). Its upstream host is [U]: the Cloud Code host here.
      "agy-fetchConfig": getRoute("agy", "/antigravity/aicode/v1alpha:fetchConfig", "https://aicode.googleapis.com/v1alpha:fetchConfig", UA.agy),
      ...Object.fromEntries(["loadCodeAssist", "listExperiments", "fetchAdminControls", "retrieveUserQuotaSummary", "fetchUserInfo", "fetchAvailableModels", "writeTrajectoryAcls"].map((m) => [
        `agy-${m}`, sideRoute("agy", `/antigravity/cloudcode/v1internal:${m}`, `https://daily-cloudcode-pa.googleapis.com/v1internal:${m}`, UA.agy),
      ])),
    },
  };
}

const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
/** An unsigned Codex-style access JWT: the store reads its claims, never its signature. */
export function codexJwt(claims: Record<string, unknown>): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(claims)}.${"s".repeat(43)}`;
}
export const codexClaims = (expSeconds: number, over: Record<string, unknown> = {}) => ({
  iss: OPENAI_ISSUER, client_id: OPENAI_CLIENT, exp: expSeconds, "https://api.openai.com/auth": { chatgpt_account_id: "acct-0001" }, email: "owner@example.com", ...over,
});
/** A `CODEX_HOME/auth.json` as `codex login` writes it, with an ID token and profile the store must discard. */
export const codexAuthJson = (expSeconds: number, o: { refresh?: string; claims?: Record<string, unknown> } = {}) => ({
  OPENAI_API_KEY: null,
  tokens: { id_token: codexJwt({ email: "owner@example.com", name: "Owner" }), access_token: codexJwt(codexClaims(expSeconds, o.claims)), refresh_token: o.refresh ?? "rt-codex-0000000000000001", account_id: "acct-0001" },
  last_refresh: "2026-12-11T00:00:00Z",
});
export const ERASURE = (checkedAt: string) => ({ provisioningFilesAbsent: true, keyringEntriesAbsent: true, noOtherRefresher: true, freshCheckFoundNoLogin: true, checkedAt });

/** File-system faults a test arms once: the next exclusive temp-file create (a clean failure) or the next rename (uncertain). */
export function faultyFs(): { fs: FsOps; faults: { open: boolean; rename: boolean; dirSync: boolean } } {
  const faults = { open: false, rename: false, dirSync: false };
  /** Directory descriptors opened while `dirSync` is armed: their fsync fails once with EIO (after a rename succeeded). */
  const dirFds = new Set<number>();
  const fs: FsOps = {
    ...unflushedFs,
    open: (file, flags, mode) => {
      if (flags === "wx" && faults.open) {
        faults.open = false;
        throw new Error("injected create failure");
      }
      const fd = realFs.open(file, flags, mode);
      if (flags === "r" && faults.dirSync && realFs.stat(file)?.isDirectory()) dirFds.add(fd);
      return fd;
    },
    fsync: (fd) => {
      if (dirFds.delete(fd) && faults.dirSync) {
        faults.dirSync = false;
        throw Object.assign(new Error("injected EIO on directory sync"), { code: "EIO" });
      }
      unflushedFs.fsync(fd);
    },
    rename: (from, to) => {
      if (faults.rename) {
        faults.rename = false;
        throw new Error("injected rename failure");
      }
      realFs.rename(from, to);
    },
  };
  return { fs, faults };
}

export const T0 = Date.parse("2026-12-12T00:00:00.000Z");

export interface GrantHarness {
  dir: string;
  policy: GatewayPolicy;
  clock: { t: number };
  /** Every record line the store wrote, in order. */
  lines: RecordInput[];
  /** Set to make the record writer refuse (RecordsUnavailable), as a failed stream does. */
  records: { fail: boolean };
  faults: { open: boolean; rename: boolean; dirSync: boolean };
  /** Open (or reopen, as after a restart) the store on the same state directory. */
  open(): GrantStore;
}

export function grantHarness(refresh: RefreshTransport, o: { force?: boolean } = {}): GrantHarness {
  const dir = stateDir();
  const policy = testPolicy({ lab: signer("lab") }, (p) => grantPolicyJson(p, o));
  const clock = { t: T0 };
  const lines: RecordInput[] = [];
  const records = { fail: false };
  const { fs, faults } = faultyFs();
  const write = (r: RecordInput): void => {
    if (records.fail) throw new RecordsUnavailable("records are unavailable");
    lines.push(structuredClone(r));
  };
  return { dir, policy, clock, lines, records, faults, open: () => GrantStore.open(dir, policy, { now: () => clock.t, write, refresh, fs }) };
}
