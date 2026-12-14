// The S §9 step 2 capture harness. It runs one genuine client binary against the real gateway, started in-process on loopback,
// with an owner-controlled TLS stub in place of the vendor, and compares what the client sent with what the gateway sent on.
//
//   node services/gateway/scripts/qualify-capture.ts --policy FILE --route ID --profile FILE --tools DIR \
//     --client-version V --image-digest sha256:<64 hex> --stub-cert PEM --stub-key PEM --stub-ca PEM --out DIR \
//     [--prompt TEXT] [--model M] [--trigger ID] [--date YYYY-MM-DD]
//
// The scenario follows from the route (qualify.ts Scenario):
// - a route with a local path: client. The client calls it.
// - an internal credit route (no local path): credit-fallback. The signed qualification policy must have
//   `creditFallback: {enabled: true, operation: <route>}`. The client calls the subscription Messages route (`--trigger`, or the
//   provider's one subscription route with plan-window claims); the stub answers each subscription attempt with a synthetic plan
//   limit and the credit attempt with a canned success, so each call must make three linked attempts.
// - an owner read (a usage route, no local path): owner-check. The signed policy must have `quotaCheck: {enabled: true,
//   operation: <route>}`. No client and no run: one admin press must make exactly one GET and no follow-up. `--profile` and
//   `--tools` are not used; the record's profileSha256 is the hash of the empty profile.
//
// 1. A vendor stub on 127.0.0.1 serves the route's upstream host with the stub certificate (which must name that host), keeps
//    each request's headers and body in memory only, and answers a canned minimal reply for the operation's protocol.
// 2. A capture front on 127.0.0.1 (same certificate, which must name 127.0.0.1) is the client's base URL. It keeps each request's
//    headers and body in memory, forwards the request one at a time to the gateway's data listener (so each call pairs with
//    exactly the vendor requests it caused) and streams the answer back.
// 3. The gateway runs from a reduced copy of the signed qualification policy: loopback listeners on free ports, a fresh test
//    issuer and fresh management bearers, only the scenario's routes and their logins, no MCP, tools, hooks or intranet, and the
//    routes' URLs pointed at the stub's port. Its vendor host resolves to 127.0.0.1 and only the stub CA is trusted. Synthetic
//    logins are imported and activated through the admin API, and one run is admitted with a PUT on control.
// 4. The client is the launch profile (the substrate adapter's `launchProfile(agentNamed(<name>))`, as JSON), rendered with
//    qualify.ts renderTemplate, the same renderer the adapters' sandbox launch uses: its files go into an inputs directory, and
//    `sh <inputs>/agent.sh` runs in an empty workspace with the prompt on stdin, the rendered env, and PATH. The client binary
//    is `<--tools>/bin/<binary>`, as the client image mounts it. Its output is discarded.
// 5. `evidence.md` and, when the capture passes, `qualified.json` (the record to paste into the signed policy; the route stays
//    `qualify` until the owner signs it `on`) are written to --out. The console gets names, presence and equality only.
//
// It never writes a header value or a body anywhere and makes no network call beyond loopback. The `qualified.json` userAgent is
// the policy's own signed fixture, copied, never a captured value. Where its protection ends: the stub proves header and field
// handling for this client and build; billing, limits, refresh and the vendor's acceptance are §9 steps 3–5, the owner's.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createEd25519Authority, newRunId, newRunKey, runKeySha256 } from "../src/ed25519-jwt.ts";
import { parseStrictJson } from "../src/json.ts";
import { sha256, validatePolicy, type GatewayPolicy, type Route } from "../src/policy.ts";
import {
  OWNER_READ_PROFILE, PROFILE_VARS, bodyFieldChanges, capturePasses, compareHeaders, evidenceMarkdown, ownerPressCall, profileSha256, qualifiedRecord, renderProfile,
  type AttemptEvidence, type CallEvidence, type GrantValues, type LaunchProfile, type ProfileVar, type Scenario, type ScenarioCheck,
} from "../src/qualify.ts";
import { startGateway } from "../src/server.ts";
import { initState } from "../src/state.ts";

/** The reduced policy's one data path: its floor listener. */
const QUALIFY_LISTENER = "qualify-gw";

type Json = Record<string, any>;

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }

const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const listenLoopback = (server: net.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

/** A free loopback port: bind 0, read it, release it. Policy ports must be 1–65535. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await listenLoopback(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const pathOf = (url: string): string => {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
};

type Reply = { status: number; headers: Record<string, string>; body: string };

/** The canned minimal reply for an operation's protocol: enough for a client to finish its turn, nothing more. */
export function cannedReply(route: Route, request: Seen, granted: string | null = null): Reply {
  let model = granted ?? "stub-model";
  try {
    const parsed = JSON.parse(request.body.toString("utf8"));
    if (typeof parsed?.model === "string") model = parsed.model;
  } catch {
    // A body that is not JSON keeps the placeholder model.
  }
  const sse = (events: [string | null, unknown][]): string => events.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
  const stream = { "content-type": "text/event-stream", "cache-control": "no-cache" };
  const resetSeconds = Math.floor(Date.now() / 1000) + 3600;
  if (route.shape.kind === "model" && route.shape.protocol === "messages") {
    return {
      status: 200,
      headers: {
        ...stream, "request-id": "req_stub", "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-5h-reset": String(resetSeconds),
        "anthropic-ratelimit-unified-5h-utilization": "0.01", "anthropic-ratelimit-unified-representative-claim": "five_hour",
      },
      body: sse([
        ["message_start", { type: "message_start", message: { id: "msg_stub", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ]),
    };
  }
  if (route.shape.kind === "model" && route.shape.protocol === "responses") {
    // A complete stream, sequence numbers and one text item: a bare `response.completed` makes Muse Code retry (k3s run 2).
    let seq = 0;
    const base = { id: "resp_stub", object: "response", created_at: Math.floor(Date.now() / 1000), model, output: [] as unknown[], status: "in_progress", usage: null as unknown };
    const item = { id: "msg_stub", type: "message", status: "in_progress", role: "assistant", content: [] as unknown[] };
    const part = { type: "output_text", text: "OK", annotations: [] };
    const done = { ...item, status: "completed", content: [part] };
    const at = { item_id: "msg_stub", output_index: 0, content_index: 0 };
    const ev = (type: string, d: Record<string, unknown>): [string, unknown] => [type, { type, sequence_number: seq++, ...d }];
    return {
      status: 200, headers: stream, body: sse([
        ev("response.created", { response: base }), ev("response.in_progress", { response: base }), ev("response.output_item.added", { output_index: 0, item }),
        ev("response.content_part.added", { ...at, part: { ...part, text: "" } }), ev("response.output_text.delta", { ...at, delta: "OK" }),
        ev("response.output_text.done", { ...at, text: "OK" }), ev("response.content_part.done", { ...at, part }), ev("response.output_item.done", { output_index: 0, item: done }),
        ev("response.completed", { response: { ...base, status: "completed", output: [done], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }),
      ]),
    };
  }
  // Cloud Code: one text candidate that finishes (an empty candidate list is no answer to agy).
  if (route.shape.kind === "model") return { status: 200, headers: stream, body: sse([[null, { response: { candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } }]]) };
  const json = (v: unknown): Reply => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(v) });
  if (route.shape.projection === "codex-usage") return json({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18_000, reset_after_seconds: 3600, reset_at: resetSeconds } } });
  // Side calls: a list naming the capture's model, in each projection's shape, so the client goes on to its model call.
  // Every field Codex 0.177 needs to decode an entry (k3s run 2); without them it falls back to bundled metadata.
  if (route.shape.projection === "codex-models") {
    return json({ models: [{ slug: model, display_name: model, supported_reasoning_levels: [], shell_type: "default", visibility: "list", supported_in_api: true, priority: 0, support_verbosity: false, truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [], apply_patch_tool_type: "freeform", base_instructions: "stub instructions" }] });
  }
  // Each list also names a model the run was not granted: the gateway's projection, not the stub, keeps it from the client.
  if (route.shape.projection === "list-models") return json({ object: "list", data: [{ id: model, object: "model" }, { id: "stub-ungranted-model", object: "model" }] });
  // agy's model registry: a map entry with its enum model and provider, the default and the sort groups, all naming the model.
  if (route.shape.projection === "agy-models") {
    return json({ models: { [model]: { displayName: model, model: "MODEL_GOOGLE_GEMINI_2_5_FLASH", modelProvider: "MODEL_PROVIDER_GOOGLE" } }, defaultAgentModelId: model, agentModelSorts: [{ displayName: "Recommended", groups: [{ modelIds: [model] }] }] });
  }
  // An onboarded account's tier: without `currentTier` agy calls `onboardUser`, which no route allows.
  if (route.shape.projection === "cloudcode-side" && new URL(route.url).pathname.endsWith(":loadCodeAssist")) {
    return json({ currentTier: { id: "standard-tier", name: "Standard" }, allowedTiers: [{ id: "standard-tier", isDefault: true }], cloudaicompanionProject: "stub-project" });
  }
  if (route.shape.projection === "userinfo") return json({ id: "stub-account" });
  if (route.shape.projection === "grok-billing") {
    return json({ config: { creditUsagePercent: 1 }, currentPeriod: { type: "monthly", start: new Date(Date.now() - 86_400_000).toISOString(), end: new Date(resetSeconds * 1000).toISOString() } });
  }
  return json({});
}

/** A synthetic Claude plan limit (S §7.3): 429, a signed plan-window claim as the representative claim, a rate_limit_error body. */
function planLimit(claim: string): Reply {
  return {
    status: 429,
    headers: {
      "content-type": "application/json", "request-id": "req_stub_limit", "anthropic-ratelimit-unified-representative-claim": claim,
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
    },
    body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "synthetic plan limit" } }),
  };
}

/** Synthetic login material of a grant kind, in the shapes grants.ts imports. Never a real credential. */
function syntheticGrant(kind: string, policy: GatewayPolicy, provider: string, now: number): { material: unknown; values: GrantValues } {
  const secret = (prefix: string): string => `${prefix}${randomBytes(24).toString("hex")}`;
  const later = new Date(now + 300 * 86_400_000).toISOString();
  const refresh = policy.providers.get(provider as Route["provider"])!.refresh;
  switch (kind) {
    case "setup": {
      const token = secret("sk-ant-oat01-capture-");
      return { material: { token, expiresAt: later }, values: { bearer: token } };
    }
    case "credit": {
      const apiKey = secret("sk-ant-api03-capture-");
      return { material: { apiKey }, values: { apiKey } };
    }
    case "chatgpt": {
      const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
      const accountId = "acct-capture";
      const claims = { iss: refresh!.issuer, client_id: refresh!.clientId, exp: Math.floor(now / 1000) + 30 * 86_400, "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
      const access = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.${randomBytes(32).toString("base64url")}`;
      return { material: { tokens: { access_token: access, refresh_token: secret("rt-capture-"), account_id: accountId } }, values: { bearer: access, accountId } };
    }
    case "grok-session": {
      const access = secret("capture-access-");
      return { material: { access_token: access, refresh_token: secret("capture-refresh-"), expires_at: later, issuer: refresh!.issuer, client_id: refresh!.clientId }, values: { bearer: access } };
    }
    case "muse-subscription": {
      const key = secret("capture-key-");
      return { material: { key, source: "onboarding" }, values: { bearer: key } };
    }
    case "agy-oauth": {
      const access = secret("capture-access-");
      return { material: { token: { access_token: access, token_type: "Bearer", refresh_token: secret("capture-refresh-"), expiry: later }, auth_method: "consumer" }, values: { bearer: access } };
    }
    default:
      throw new Error(`no synthetic material for grant kind ${kind}`);
  }
}

/** The scenario a route's signed shape implies, and the subscription route a credit-fallback capture's client calls. */
function plan(raw: Json, routeId: string, trigger: string | null): { scenario: Scenario; provider: string; triggerId: string | null } {
  const entry = Object.entries(raw.providers as Json).find(([, v]) => (v as Json).routes && Object.hasOwn((v as Json).routes, routeId));
  if (!entry) throw new Error(`the policy has no route ${routeId}`);
  const [name, provider] = entry as [string, Json];
  const route = provider.routes[routeId] as Json;
  if (route.route !== "qualify") throw new Error(`route ${routeId} is ${route.route}, not qualify`);
  const scenario: Scenario = route.path !== null ? "client" : route.class === "credit" ? "credit-fallback" : "owner-check";
  if (scenario === "client") return { scenario, provider: name, triggerId: null };
  if (scenario === "owner-check") {
    if (provider.quotaCheck?.enabled !== true || provider.quotaCheck.operation !== routeId) throw new Error(`an owner-check capture needs the signed policy's quotaCheck enabled with operation ${routeId}`);
    return { scenario, provider: name, triggerId: null };
  }
  if (provider.creditFallback?.enabled !== true || provider.creditFallback.operation !== routeId) throw new Error(`a credit-fallback capture needs the signed policy's creditFallback enabled with operation ${routeId}`);
  const candidates = Object.entries(provider.routes as Json).filter(([, r]) => r.class === "subscription" && r.path !== null && Array.isArray(r.planWindowClaims)).map(([id]) => id);
  const triggerId = trigger ?? (candidates.length === 1 ? candidates[0]! : null);
  if (triggerId === null) throw new Error(`name the subscription route the client calls with --trigger: one of ${candidates.join(", ") || "none"}`);
  if (!candidates.includes(triggerId)) throw new Error(`--trigger ${triggerId} is not a subscription route with plan-window claims`);
  return { scenario, provider: name, triggerId };
}

/**
 * The reduced copy of the signed policy the capture gateway runs. Only fields outside the routes' contracts change, except the
 * route URLs' port when `stubPort` is given: the contract hash is always taken from the copy with the signed URLs.
 */
function reducedPolicy(raw: Json, routeId: string, s: ReturnType<typeof plan>, o: { ports: number[]; jwks: unknown; controlSha256: string; adminSha256: string; stubPort: number | null }): Json {
  const p: Json = structuredClone(raw);
  const iss = p.qualifyIssuer;
  if (typeof iss !== "string") throw new Error("the policy is not a qualification deployment: qualifyIssuer is null");
  const provider = p.providers[s.provider] as Json;
  const principal = p.principals?.[iss] as Json | undefined;
  if (!principal) throw new Error(`the qualify issuer ${iss} is not a principal`);
  // owner-check keeps the provider's routes (its check needs the subscription qualified). A client capture also keeps the
  // provider's other `qualify` subscription routes with a local path: the side calls a client makes before its model call
  // (k3s run: Grok, Muse and agy each list models or check eligibility first). A credit capture keeps its two routes.
  const sideIds = s.scenario === "client" ? Object.entries(provider.routes as Json).filter(([id, r]) => id !== routeId && r.route === "qualify" && r.path !== null && r.class === "subscription").map(([id]) => id) : [];
  const kept = s.scenario === "owner-check" ? Object.keys(provider.routes) : [routeId, ...(s.triggerId ? [s.triggerId] : []), ...sideIds];
  const routes: Json = {};
  for (const id of kept) {
    const route = provider.routes[id] as Json;
    // A route keeps its signed fields; a forced refresh belongs to step 5, not to a stub capture.
    if (route.fixtures) delete route.fixtures.forceRefreshOnce;
    if (o.stubPort !== null) {
      const url = new URL(route.url);
      url.port = String(o.stubPort);
      route.url = url.href;
    }
    routes[id] = route;
  }
  provider.routes = routes;
  const kinds = new Set<string>();
  for (const route of Object.values(routes) as Json[]) {
    const kindOf = (provider.credentials as Json[]).find((c) => (route.class === "credit" ? c.kind === "credit" : c.kind !== "credit"))?.kind;
    if (kindOf) kinds.add(kindOf);
  }
  provider.credentials = (provider.credentials as Json[]).filter((c) => kinds.has(c.kind));
  if (!kinds.has("credit")) delete provider.creditAcknowledgement;
  if (Object.hasOwn(provider, "creditFallback") && s.scenario !== "credit-fallback") provider.creditFallback = { enabled: false };
  if (s.scenario !== "owner-check") provider.quotaCheck = { enabled: false };
  p.providers = { [s.provider]: provider };
  const [data, connect, control, admin] = o.ports;
  // One loopback floor (data, CONNECT and control on their own ports) and a loopback admin, in policy v3's shape.
  p.listeners = {
    [QUALIFY_LISTENER]: { planes: ["data", "connect", "control"], ports: { data, connect, control }, host: "127.0.0.1", tls: false },
    "qualify-admin": { planes: ["admin"], host: "127.0.0.1", port: admin, tls: false },
  };
  p.adminSha256 = o.adminSha256;
  // The issuer's ceiling narrowed to the operation the run calls; the signed ceiling must already grant it.
  const ceiling = principal.grants as Json;
  const none = { allowedTools: [], egress: [], intranet: [] };
  let grants: Json = { ...ceiling, ...none, operations: [], billing: [], allowedModels: [], creditFallback: false };
  if (s.scenario !== "owner-check") {
    const called = s.triggerId ?? routeId;
    const route = routes[called] as Json;
    const billing = route.class === "credit" ? "credit:anthropic" : `subscription:${s.provider}`;
    if (!ceiling?.operations?.includes(called) || !ceiling?.billing?.includes(billing)) throw new Error(`the qualify issuer's ceiling does not grant ${called} with ${billing}`);
    if (s.scenario === "credit-fallback" && ceiling.creditFallback !== true) throw new Error("the qualify issuer's ceiling does not grant creditFallback");
    const sides = sideIds.filter((id) => (ceiling.operations as string[]).includes(id));
    grants = { ...ceiling, ...none, operations: [called, ...sides], billing: [billing], allowedModels: (ceiling.allowedModels as string[]).filter((m) => (provider.models as string[]).includes(m)), creditFallback: s.scenario === "credit-fallback", repos: {} };
  }
  p.principals = { [iss]: { listener: QUALIFY_LISTENER, audience: principal.audience, prefix: principal.prefix, jwks: o.jwks, controlSha256: o.controlSha256, grants, limits: principal.limits } };
  p.mcp = null;
  p.tools = {};
  p.hooks = {};
  p.intranet = {};
  const authorities = new Map<string, { host: string; port: number }>();
  for (const u of [...(Object.values(routes) as Json[]).map((r) => r.url as string), ...(provider.refresh ? [provider.refresh.url as string] : [])]) {
    const url = new URL(u);
    authorities.set(`${url.hostname}:${url.port || 443}`, { host: url.hostname, port: Number(url.port || 443) });
  }
  p.network.destinations = [...authorities.values()];
  return p;
}

function readProfile(file: string): LaunchProfile {
  const raw = parseStrictJson(fs.readFileSync(file), { maxBytes: 1_048_576, maxDepth: 8 }) as Json;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("the launch profile must be an object");
  for (const key of Object.keys(raw)) if (key !== "env" && key !== "files") throw new Error(`the launch profile has unknown field ${key}`);
  const strings = (v: unknown, what: string): Record<string, string> => {
    if (typeof v !== "object" || v === null || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string")) throw new Error(`the launch profile's ${what} must map names to strings`);
    return v as Record<string, string>;
  };
  const files = strings(raw.files, "files");
  // Input files are flat names in one directory, as the sandbox mounts them; agent.sh is the entry point.
  for (const name of Object.keys(files)) if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error("a launch profile file must be a plain file name");
  if (typeof files["agent.sh"] !== "string") throw new Error("the launch profile has no agent.sh");
  return { env: strings(raw.env, "env"), files };
}

export interface CaptureOptions {
  policyFile: string;
  routeId: string;
  /** The launch profile JSON and the client image's mount; null for owner-check, which runs no client. */
  profileFile: string | null;
  tools: string | null;
  prompt: string;
  model: string | null;
  trigger: string | null;
  clientVersion: string;
  imageDigest: string;
  stubCert: Buffer;
  stubKey: Buffer;
  stubCaFile: string;
  outDir: string;
  date: string;
  log: (line: string) => void;
}

const digestOf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const betasOf = (h: http.IncomingHttpHeaders): string[] => {
  const v = h["anthropic-beta"];
  return v === undefined ? [] : (Array.isArray(v) ? v.join(",") : v).split(",").map((b) => b.trim()).filter(Boolean);
};

export async function capture(o: CaptureOptions): Promise<{ pass: boolean; calls: CallEvidence[]; scenario: Scenario }> {
  const raw = parseStrictJson(fs.readFileSync(o.policyFile), { maxBytes: 1_048_576, maxDepth: 32 }) as Json;
  const iss = raw.qualifyIssuer as string;
  const principal = raw.principals?.[iss] as Json | undefined;
  if (typeof iss !== "string" || !principal) throw new Error("the policy is not a qualification deployment with its qualify issuer as a principal");
  const s = plan(raw, o.routeId, o.trigger);
  const client = s.scenario !== "owner-check";
  if (client && (o.profileFile === null || o.tools === null)) throw new Error("--profile and --tools are required unless the route is an owner read");
  const profile: LaunchProfile = client ? readProfile(o.profileFile!) : OWNER_READ_PROFILE;
  const signer = createEd25519Authority({ issuer: iss, audience: String(principal.audience) });
  const controlBearer = randomBytes(32).toString("hex");
  const adminBearer = randomBytes(32).toString("hex");
  const load = { imageDigest: o.imageDigest, hookTokenEnv: new Set<string>(), mcpToken: false };
  const ports = [await freePort(), await freePort(), await freePort(), await freePort()];
  const common = { ports, jwks: signer.jwks(), controlSha256: sha256(controlBearer), adminSha256: sha256(adminBearer) };

  // The contract comes from the signed route (its own URL); the running copy differs only in the URLs' port.
  const signed = validatePolicy(reducedPolicy(raw, o.routeId, s, { ...common, stubPort: null }), load);
  const signedRoute = signed.routes.get(o.routeId)!;
  const refresh = signed.providers.get(signedRoute.provider)!.refresh;
  if (s.triggerId && signed.routes.get(s.triggerId)!.shape.protocol !== "messages") throw new Error(`--trigger ${s.triggerId} is not a Messages route`);

  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qualify-capture-")));
  // The profile's paths are rendered into shell and TOML text: keep them plain.
  if (!/^[A-Za-z0-9/._-]+$/.test(temp)) throw new Error(`the temporary directory ${temp} has characters a rendered profile can't carry: set TMPDIR`);
  const cleanups: (() => Promise<void> | void)[] = [() => fs.rmSync(temp, { recursive: true, force: true })];
  try {
    // 1. The vendor stub: in-memory record of each request, canned reply.
    const upstream: Seen[] = [];
    let running: GatewayPolicy = signed;
    // The capture's model once chosen: side replies (model lists) name it, so the client can go on to its model call.
    let captureModel: string | null = o.model;
    const stub = https.createServer({ cert: o.stubCert, key: o.stubKey }, async (req, res) => {
      const seen: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: await readBody(req) };
      upstream.push(seen);
      // Each request is answered as the route whose upstream path and query it names (side calls first, then the model call).
      const route = [...running.routes.values()].find((r) => { const u = new URL(r.url); return `${u.pathname}${u.search}` === seen.url; }) ?? running.routes.get(o.routeId)!;
      let reply: Reply;
      if (s.scenario === "credit-fallback") {
        // Subscription and credit attempts may name the same upstream path: the credit route's key header tells them apart.
        const trigger = running.routes.get(s.triggerId!)!;
        const credit = running.routes.get(o.routeId)!;
        const keyHeader = Object.entries(credit.add).find(([, a]) => a.source === "grantApiKey")![0];
        let model = "";
        try {
          model = String(JSON.parse(seen.body.toString("utf8"))?.model ?? "");
        } catch {
          // Not JSON: no claim covers it, and the gateway would not have sent it.
        }
        const claim = trigger.planWindowClaims.find((c) => c.models.includes(model))?.claim ?? trigger.planWindowClaims[0]?.claim ?? "five_hour";
        reply = seen.headers[keyHeader] !== undefined ? cannedReply(credit, seen, captureModel) : planLimit(claim);
      } else reply = cannedReply(route, seen, captureModel);
      res.writeHead(reply.status, { ...reply.headers, "content-length": String(Buffer.byteLength(reply.body)) });
      res.end(reply.body);
    });
    const stubPort = await listenLoopback(stub);
    cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
    stub.on("connection", (c: net.Socket) => cleanups.push(() => void c.destroy()));

    const reduced = reducedPolicy(raw, o.routeId, s, { ...common, stubPort });
    const policy = validatePolicy(reduced, load);
    running = policy;
    const route = policy.routes.get(o.routeId)!;
    const trigger = s.triggerId ? policy.routes.get(s.triggerId)! : null;
    const bytes = Buffer.from(JSON.stringify(reduced));
    const stateDir = path.join(temp, "state");
    initState(stateDir);
    const vendorHosts = new Set([...policy.routes.values()].map((r) => new URL(r.url).hostname));
    const gateway = await startGateway({
      config: { policyFile: path.join(temp, "policy.json"), policySha256: sha256(bytes), stateDir, imageDigest: o.imageDigest, tls: null, mcpToken: null, hookTokens: new Map() },
      policy, policySha256: sha256(bytes),
      resolve: async (host) => (vendorHosts.has(host) ? ["127.0.0.1"] : []),
      rules: { public: { private: false, internalCidrs: [], protectedCidrs: [], allowLoopback: true }, internal: { private: true, internalCidrs: [], protectedCidrs: [], allowLoopback: true } },
      upstreamCa: fs.readFileSync(o.stubCaFile),
    });
    cleanups.push(() => gateway.close());

    const local = async (port: number | null, method: string, target: string, bearer: string, body: unknown): Promise<{ status: number; json: any }> => {
      const response = await fetch(`http://127.0.0.1:${port}${target}`, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: body === undefined ? null : JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) : null };
    };

    // 2. Synthetic logins for every label the kept routes use, imported and activated through admin.
    const grants: GrantValues[] = [];
    const secrets: string[] = [];
    const provider = policy.providers.get(route.provider)!;
    for (const cred of provider.credentials) {
      const g = syntheticGrant(cred.kind, policy, route.provider, Date.now());
      grants.push(g.values);
      secrets.push(...Object.values(g.values));
      const base = `/admin/v1/providers/${route.provider}/credentials`;
      const imported = await local(gateway.port("qualify-admin"), "POST", base, adminBearer, { label: cred.label, material: g.material });
      if (imported.status !== 200) throw new Error(`synthetic import of ${cred.label} was refused: ${imported.json?.error?.code ?? imported.status}`);
      const proof = { provisioningFilesAbsent: true, keyringEntriesAbsent: true, noOtherRefresher: true, freshCheckFoundNoLogin: true, checkedAt: new Date().toISOString() };
      const activated = await local(gateway.port("qualify-admin"), "POST", `${base}/${cred.label}/activate`, adminBearer, proof);
      if (activated.status !== 200) throw new Error(`synthetic activation of ${cred.label} was refused: ${activated.json?.error?.code ?? activated.status}`);
    }
    const idleUpstream = upstream.length;

    const calls: { name: string; inbound: Seen; outbound: Seen[]; status: number; refusal: string | null }[] = [];
    const checks: ScenarioCheck[] = [];
    let clientExit: number | null = null;
    let sessionId = "";
    if (s.scenario === "owner-check") {
      // One press on the first login of the read's kind; no run, no client.
      const label = provider.credentials.find((c) => c.kind === route.kind)!.label;
      const press = await local(gateway.port("qualify-admin"), "POST", `/admin/v1/providers/${route.provider}/credentials/${label}/quota-check`, adminBearer, undefined);
      const atReply = upstream.length;
      // A follow-up would come from the gateway on its own: give it time to show, then count again.
      await new Promise((resolve) => setTimeout(resolve, 250));
      calls.push({ name: ownerPressCall(route), inbound: { method: "POST", url: "", headers: {}, body: Buffer.alloc(0) }, outbound: upstream.slice(idleUpstream), status: press.status, refusal: press.status === 200 ? null : String(press.json?.error?.code ?? press.status) });
      const sent = upstream.slice(idleUpstream);
      checks.push(
        { name: "Exactly one GET reached the vendor stub", ok: atReply - idleUpstream === 1 && sent[0]?.method === "GET" },
        { name: "No follow-up request after the reply", ok: upstream.length === atReply },
        { name: "The admin reply is the typed projection, with at least one quota observation", ok: press.status === 200 && Array.isArray(press.json?.observations) && press.json.observations.length > 0 },
      );
    } else {
      // 3. One run admitted for the called operation alone, renewed while the client works (a token lives at most ten minutes).
      const ceiling = policy.principals.get(iss)!;
      const called = trigger ?? route;
      const runKey = newRunKey();
      secrets.push(runKey);
      const deadline = Math.floor(Date.now() / 1000) + ceiling.limits.runSeconds - 5;
      const runId = newRunId(ceiling.prefix, deadline);
      sessionId = `${ceiling.prefix}capture`;
      const models = provider.models.filter((m) => ceiling.grants.allowedModels.includes(m));
      const covered = trigger ? models.filter((m) => trigger.planWindowClaims.some((c) => c.models.includes(m))) : models;
      const model = o.model ?? covered[0];
      if (model === undefined || !covered.includes(model)) throw new Error(`the capture model must be one of ${covered.join(", ") || "none"}${trigger ? " (covered by a plan-window claim)" : ""}`);
      captureModel = model;
      // The called operation plus the side routes the reduced policy kept and granted (a client may need several before its model call).
      const runGrants = { allowedTools: [], allowedModels: models, billing: [called.billing], operations: ceiling.grants.operations, egress: [], intranet: [], creditFallback: s.scenario === "credit-fallback", repos: {} };
      const admit = async (): Promise<void> => {
        const token = signer.sign({ runId, sessionId, deadline, subject: "qualify-capture", grants: runGrants });
        const put = await local(gateway.port(QUALIFY_LISTENER, "control"), "PUT", `/control/v1/runs/${runId}`, controlBearer, { token, runKeySha256: runKeySha256(runKey), deadline, delegations: {} });
        if (put.status !== 200) throw new Error(`the capture run was refused: ${put.json?.error?.code ?? put.status}`);
      };
      await admit();
      const renew = setInterval(() => void admit().catch(() => {}), 240_000);
      renew.unref();
      cleanups.push(() => clearInterval(renew));

      // 4. The capture front: one call at a time, so each pairs with exactly the vendor requests it caused.
      let queue: Promise<void> = Promise.resolve();
      const callable = [...policy.routes.values()].filter((r) => r.path !== null);
      const callName = (c: Seen): string => {
        const own = callable.find((r) => r.path === c.url && r.method === c.method);
        if (own) return `${c.method} ${own.id}`;
        const [pathname, query] = c.url.split("?", 2);
        const masked = (pathname ?? "").split("/").map((seg) => (seg === "" || /^[A-Za-z][A-Za-z0-9._:-]{0,39}$/.test(seg) && !/[0-9a-f]{8,}/i.test(seg) ? seg : "*")).join("/");
        return `${/^[A-Z]{1,10}$/.test(c.method) ? c.method : "?"} unlisted ${masked}${query === undefined ? "" : "?…"}`;
      };
      const front = https.createServer({ cert: o.stubCert, key: o.stubKey }, (req, res) => {
        queue = queue.then(async () => {
          const inbound: Seen = { method: req.method ?? "", url: req.url ?? "/", headers: req.headers, body: await readBody(req) };
          const before = upstream.length;
          const entry = { name: callName(inbound), inbound, outbound: [] as Seen[], status: 0, refusal: null as string | null };
          calls.push(entry);
          await new Promise<void>((resolve) => {
            const forward = http.request({ host: "127.0.0.1", port: gateway.port(QUALIFY_LISTENER, "data"), method: inbound.method, path: inbound.url, headers: req.rawHeaders, agent: false }, (answer) => {
              const refusal = answer.headers["x-blacksand-refusal"];
              entry.status = answer.statusCode ?? 0;
              entry.refusal = typeof refusal === "string" ? refusal : null;
              res.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
              answer.pipe(res);
              answer.on("end", () => resolve());
              answer.on("error", () => resolve());
              res.on("close", () => resolve());
            });
            forward.on("error", () => {
              entry.refusal = "front_forward_failed";
              res.destroy();
              resolve();
            });
            forward.end(inbound.body);
          });
          entry.outbound = upstream.slice(before);
        });
      });
      const frontPort = await listenLoopback(front);
      cleanups.push(() => new Promise<void>((resolve) => front.close(() => resolve())));
      front.on("connection", (c: net.Socket) => cleanups.push(() => void c.destroy()));

      // 5. The client: the profile rendered with the capture's values, in an isolated home with nothing of this process's
      // environment but PATH. CONNECT goes to the capture gateway's own listener, where the run has no egress grant.
      const home = path.join(temp, "home");
      const inputs = path.join(temp, "inputs");
      const workspace = path.join(temp, "workspace");
      for (const dir of [home, inputs, workspace]) fs.mkdirSync(dir, { mode: 0o700 });
      const vars: Record<ProfileVar, string> = {
        BLACKSAND_RUN_KEY: runKey, BLACKSAND_BASE_URL: `https://127.0.0.1:${frontPort}`, BLACKSAND_PROXY_URL: `http://run:${runKey}@127.0.0.1:${gateway.port(QUALIFY_LISTENER, "connect")}`,
        BLACKSAND_NO_PROXY: "127.0.0.1", BLACKSAND_GATEWAY_NAME: "127.0.0.1", BLACKSAND_CA_FILE: o.stubCaFile, BLACKSAND_HOME: home, BLACKSAND_INPUTS: inputs,
        BLACKSAND_TOOLS: path.resolve(o.tools!), BLACKSAND_DEADLINE: new Date(deadline * 1000).toISOString(), BLACKSAND_MODEL: model,
      };
      if (PROFILE_VARS.some((v) => vars[v] === undefined)) throw new Error("a profile placeholder has no capture value");
      const rendered = renderProfile(profile, vars);
      for (const [name, content] of Object.entries(rendered.files)) fs.writeFileSync(path.join(inputs, name), content, { mode: 0o600 });
      fs.writeFileSync(path.join(inputs, "prompt"), o.prompt, { mode: 0o600 });
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...rendered.env };
      clientExit = await new Promise<number | null>((resolve) => {
        const child = spawn("sh", [path.join(inputs, "agent.sh")], { env, cwd: workspace, stdio: ["pipe", "ignore", "ignore"] });
        child.on("error", () => resolve(127));
        child.on("exit", (code) => resolve(code));
        child.stdin.on("error", () => {});
        child.stdin.end(o.prompt);
      });
      await queue;

      if (s.scenario === "credit-fallback") {
        // Three linked attempts per call, from the gateway's own record: one request id, two limited subscription attempts on
        // two different logins, then one credit attempt naming both as its sources.
        const records: Json[] = [];
        for (let after = 0, pages = 0; pages < 100; pages++) {
          const page = await local(gateway.port(QUALIFY_LISTENER, "control"), "GET", `/control/v1/sessions/${sessionId}/records?limit=500&after=${after}`, controlBearer, undefined);
          if (page.status !== 200) throw new Error(`the capture's records could not be read: ${page.json?.error?.code ?? page.status}`);
          records.push(...((page.json.records ?? []) as Json[]));
          // The range is done when `next` reaches `through` (records.ts scan).
          if (typeof page.json.next !== "number" || page.json.next <= after || page.json.next >= page.json.through) break;
          after = page.json.next;
        }
        const accepts = records.filter((r) => r.kind === "call" && r.event === "accept");
        const byRequest = new Map<string, Json[]>();
        for (const a of accepts) byRequest.set(String(a.requestId), [...(byRequest.get(String(a.requestId)) ?? []), a]);
        const credit = provider.credentials.find((c) => c.kind === "credit")!.label;
        const own = calls.filter((c) => c.name === `${trigger!.method} ${trigger!.id}`);
        const keyHeader = Object.entries(route.add).find(([, a]) => a.source === "grantApiKey")![0];
        const apiKeys = grants.map((g) => g.apiKey).filter((k): k is string => k !== undefined);
        checks.push(
          { name: "Each call's two subscription attempts used the two different logins", ok: own.length > 0 && own.every((c) => c.outbound.length === 3 && c.outbound[0]!.headers.authorization !== c.outbound[1]!.headers.authorization) },
          { name: "The credit attempt carried the credit key and no subscription bearer", ok: own.length > 0 && own.every((c) => c.outbound.length === 3 && apiKeys.includes(String(c.outbound[2]!.headers[keyHeader])) && c.outbound[2]!.headers.authorization === undefined) },
          { name: "The credit attempt carried no OAuth beta, only the credit route's signed betas", ok: own.length > 0 && own.every((c) => c.outbound.length === 3 && betasOf(c.outbound[2]!.headers).every((b) => route.betas.includes(b) && !/^oauth-/.test(b))) },
          { name: "All three attempts sent the same body", ok: own.length > 0 && own.every((c) => c.outbound.length === 3 && new Set(c.outbound.map((x) => digestOf(x.body))).size === 1) },
          {
            name: "The record links three attempts per call: one request id, the credit accept billed credit and sourced from the two limited attempts",
            ok: own.length > 0 && byRequest.size === own.length && [...byRequest.values()].every((a) => a.length === 3 && a[2]!.label === credit && a[2]!.billing === "credit:anthropic" && JSON.stringify(a[2]!.sources) === JSON.stringify([a[0]!.id, a[1]!.id])),
          },
        );
      }
    }

    // 6. Compare in memory, then write names and booleans only.
    const operationFor = (name: string, j: number): Route => {
      if (trigger && name === `${trigger.method} ${trigger.id}`) return j < 2 ? trigger : route;
      // A side call the client made first is compared with its own route, not the one being qualified.
      const side = /^[A-Z]+ (\S+)$/.exec(name)?.[1];
      const own = side === undefined ? undefined : policy.routes.get(side);
      return own && own.provider === route.provider ? own : route;
    };
    const evidenceCalls: CallEvidence[] = calls.map((c) => ({
      call: c.name,
      outcome: c.outbound.length ? "relayed" : "refused",
      status: c.status,
      refusal: c.refusal,
      attempts: c.outbound.map((out, j): AttemptEvidence => {
        const rt = operationFor(c.name, j);
        return {
          operation: rt.id,
          target: out.method === rt.method && out.url === pathOf(rt.url),
          headers: compareHeaders(c.inbound.headers, out.headers, rt, { bodyBytes: out.body.length, grants }),
          body: bodyFieldChanges(c.inbound.body, out.body),
        };
      }),
    }));
    const signedTrigger = s.triggerId ? signed.routes.get(s.triggerId)! : null;
    const profileHash = profileSha256(profile, secrets);
    const contract = qualifiedRecord(signedRoute, refresh, { date: o.date, version: o.clientVersion, imageDigest: o.imageDigest, profileSha256: profileHash, artifact: "-", markdown: "" }).contractSha256;
    const input = { route: signedRoute, scenario: s.scenario, trigger: signedTrigger, idleUpstream, clientExit, calls: evidenceCalls, checks };
    const markdown = evidenceMarkdown({ ...input, clientVersion: o.clientVersion, imageDigest: o.imageDigest, profileSha256: profileHash, contractSha256: contract, date: o.date });
    const pass = capturePasses(input);
    fs.mkdirSync(o.outDir, { recursive: true });
    fs.writeFileSync(path.join(o.outDir, "evidence.md"), markdown);
    const qualifiedFile = path.join(o.outDir, "qualified.json");
    fs.rmSync(qualifiedFile, { force: true });
    if (pass) {
      const artifact = `.council/research/gateway-proxy/qualifications/${signedRoute.provider}/${signedRoute.id}/${o.imageDigest.slice("sha256:".length)}.md`;
      const fixture = signedRoute.fixtures?.qualificationUserAgent;
      const record = qualifiedRecord(signedRoute, refresh, { date: o.date, version: o.clientVersion, imageDigest: o.imageDigest, profileSha256: profileHash, artifact, markdown, ...(fixture === undefined ? {} : { userAgent: fixture }) });
      fs.writeFileSync(qualifiedFile, `${JSON.stringify(record, null, 2)}\n`);
    }

    o.log(`capture ${signedRoute.provider}/${signedRoute.id} (${s.scenario}): ${pass ? "pass" : "FAIL"} (vendor requests before the client: ${idleUpstream}, client exit: ${client ? (clientExit ?? "signal") : "no client"})`);
    for (const c of checks) o.log(`check ${c.ok ? "ok" : "FAILED"}: ${c.name}`);
    for (const [i, c] of evidenceCalls.entries()) {
      o.log(`call ${i + 1} ${c.call}: ${c.outcome} ${c.status}${c.refusal ? ` ${c.refusal}` : ""}, upstream ${c.attempts.length}`);
      for (const a of c.attempts) {
        o.log(`  -> ${a.operation}: target ${a.target ? "yes" : "NO"}, headers ${a.headers.pass ? "pass" : "FAIL"}`);
        for (const row of a.headers.rows) o.log(`    ${row.name} ${row.rule} inbound=${row.inbound ? "yes" : "no"} outbound=${row.outbound ? "yes" : "no"} equal=${row.equal === null ? "-" : row.equal ? "yes" : "no"}${row.ok ? "" : " NOT OK"}`);
        o.log(`    carrier removed=${a.headers.carrierRemoved ? "yes" : "no"} user-agent fixture inbound=${a.headers.userAgent.inbound ?? "-"} outbound=${a.headers.userAgent.outbound ?? "-"}`);
        o.log(`    dropped body fields: ${a.body.dropped.join(", ") || "none"}`);
      }
    }
    o.log(`wrote ${path.join(o.outDir, "evidence.md")}${pass ? ` and ${qualifiedFile}` : ""}`);
    return { pass, calls: evidenceCalls, scenario: s.scenario };
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      policy: { type: "string" }, route: { type: "string" }, profile: { type: "string" }, tools: { type: "string" }, prompt: { type: "string" },
      model: { type: "string" }, trigger: { type: "string" }, "client-version": { type: "string" }, "image-digest": { type: "string" },
      "stub-cert": { type: "string" }, "stub-key": { type: "string" }, "stub-ca": { type: "string" }, out: { type: "string" }, date: { type: "string" },
    },
    strict: true,
  });
  const need = (name: keyof typeof values): string => {
    const v = values[name];
    if (typeof v !== "string" || v === "") throw new Error(`--${name} is required`);
    return v;
  };
  const imageDigest = need("image-digest");
  if (!/^sha256:[0-9a-f]{64}$/.test(imageDigest)) throw new Error("--image-digest must be sha256:<64 hex>");
  const date = values.date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date must be YYYY-MM-DD");
  const result = await capture({
    policyFile: need("policy"), routeId: need("route"), profileFile: values.profile ?? null, tools: values.tools ?? null,
    prompt: values.prompt ?? "Reply with the single word ok.", model: values.model ?? null, trigger: values.trigger ?? null, clientVersion: need("client-version"),
    imageDigest, stubCert: fs.readFileSync(need("stub-cert")), stubKey: fs.readFileSync(need("stub-key")), stubCaFile: path.resolve(need("stub-ca")),
    outDir: need("out"), date, log: (line) => process.stdout.write(`${line}\n`),
  });
  return result.pass ? 0 : 1;
}

if (import.meta.url.startsWith("file:") && process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`qualify-capture: ${(error as Error).message}\n`);
      process.exit(2);
    },
  );
}
