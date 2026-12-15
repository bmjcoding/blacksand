// Owner qualification (spec §9): the comparison the capture harness runs on a genuine client's call, the redacted evidence file it
// writes, and the `qualified` record that binds that evidence to the route's contract hash. Pure: no I/O, no clock.
//
// - `compareHeaders` holds header values only while it compares them and returns names, presence and equality booleans. The exact
//   User-Agent is reported only as equal or not equal to the route's signed `fixtures.qualificationUserAgent`.
// - `evidenceMarkdown` writes names, booleans, fixed outcome codes and the owner's unchecked boxes: no value, no payload.
// - `qualifiedRecord` / `checkEvidence` bind and verify the evidence digest and the contract hash (`policy.contractSha256`). The
//   gateway itself checks contract and image at load; this is the owner's and installer's check of the evidence bytes.
//
// Where its protection ends: a stub capture proves how the gateway handles the client's headers and body fields. It proves
// nothing about billing, limits, refresh or the vendor's acceptance of the call: §9 steps 3–5 are the owner's, by hand.
import type { IncomingHttpHeaders } from "node:http";
import { canonical, contractSha256, sha256, type Qualified, type Refresh, type Route } from "./policy.ts";

/** Carriers a sandbox may send: always removed, never copied. */
const CARRIERS = ["authorization", "x-api-key"] as const;
/** Hop-by-hop framing the HTTP client writes for the gateway's own connection (`agent: false` sends `connection: close`). */
const TRANSPORT = new Set(["connection"]);
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface HeaderRow {
  /** The header name, or `<unprintable>` for a name outside `[a-z0-9-]`. */
  name: string;
  /** pass: copied from the caller; add: the route's declared addition; transport: hop-by-hop framing; dropped: inbound only; unexplained: outbound with no rule. */
  rule: "pass" | "add" | "transport" | "dropped" | "unexplained";
  inbound: boolean;
  outbound: boolean;
  /** pass: outbound equals inbound. add: outbound equals the value its source must produce. Null where nothing decides it. */
  equal: boolean | null;
  ok: boolean;
}

export interface HeaderComparison {
  rows: HeaderRow[];
  /** Inbound names the route does not pass (carriers included), sorted. */
  dropped: string[];
  /** Outbound names no pass, add or transport rule explains: each fails the comparison. */
  unexplained: string[];
  /** No outbound header value contains an inbound carrier's token. */
  carrierRemoved: boolean;
  /** Equal to the route's signed `fixtures.qualificationUserAgent`; null when the route has none. */
  userAgent: { inbound: boolean | null; outbound: boolean | null };
  pass: boolean;
}

/** The secret values a capture imported, so additions from grant sources can be checked for equality too. */
export interface GrantValues { bearer?: string; apiKey?: string; accountId?: string }

const values = (v: string | string[] | number | undefined): string[] | null => (v === undefined ? null : Array.isArray(v) ? v : [String(v)]);
const same = (a: string[] | null, b: string[] | null): boolean => a !== null && b !== null && a.length === b.length && a.every((x, i) => x === b[i]);
/** `anthropic-beta` goes out as the checked list joined by commas (wire.checkBetas trims each entry): compare as lists. */
const betaList = (v: string[] | null): string[] | null => v && v.join(",").split(",").map((b) => b.trim());
const signedBetas = (v: string[] | null, signed: readonly string[]): string[] | null => {
  const kept = (betaList(v) ?? []).filter((b) => signed.includes(b));
  return kept.length ? kept : null;
};

/**
 * S §9 step 2: outbound must equal approved inbound (the route's `pass` names, carriers removed) plus the route's declared
 * additions (`add`, including the §5.1 host/content-length/accept-encoding rebuild). `o.bodyBytes` is the outbound body length and
 * `o.grants` the imported values, when the caller knows them; without them those additions are checked for presence only.
 */
export function compareHeaders(inbound: IncomingHttpHeaders, outbound: IncomingHttpHeaders, route: Route, o: { bodyBytes?: number; grants?: readonly GrantValues[] } = {}): HeaderComparison {
  const pass = new Set(route.pass);
  const add = route.add;
  const names = [...new Set([...route.pass, ...Object.keys(add), ...Object.keys(inbound), ...Object.keys(outbound)])].sort();
  const grants = o.grants ?? [];
  const expected = (name: string, out: string[] | null): boolean | null => {
    const a = add[name]!;
    const one = out?.length === 1 ? out[0]! : null;
    const anyGrant = (pick: (g: GrantValues) => string | undefined, wrap: (s: string) => string): boolean | null => {
      const candidates = grants.map(pick).filter((s): s is string => typeof s === "string");
      return candidates.length ? one !== null && candidates.some((s) => wrap(s) === one) : null;
    };
    switch (a.source) {
      case "authority": return one === new URL(route.url).host;
      case "identity": return one === "identity";
      case "constant": return one === a.value;
      case "bodyBytes": return o.bodyBytes === undefined ? null : one === String(o.bodyBytes);
      case "lastCliUserAgent": return route.fixtures?.qualificationUserAgent === undefined ? null : one === route.fixtures.qualificationUserAgent;
      case "grantBearer": return anyGrant((g) => g.bearer, (s) => `Bearer ${s}`);
      case "grantApiKey": return anyGrant((g) => g.apiKey, (s) => s);
      case "grantAccountId": return anyGrant((g) => g.accountId, (s) => s);
    }
  };
  const rows: HeaderRow[] = [];
  for (const name of names) {
    const inV = values(inbound[name]);
    const outV = values(outbound[name]);
    const row = (rule: HeaderRow["rule"], equal: boolean | null, ok: boolean): void => {
      rows.push({ name: NAME.test(name) ? name : "<unprintable>", rule, inbound: inV !== null, outbound: outV !== null, equal, ok });
    };
    if (Object.hasOwn(add, name)) {
      const equal = outV === null ? null : expected(name, outV);
      row("add", equal, outV !== null && equal !== false);
    } else if (pass.has(name)) {
      // anthropic-beta goes out as the caller's betas this route signs (a credit attempt drops the OAuth beta); none: no header.
      const want = name === "anthropic-beta" ? signedBetas(inV, route.betas) : inV;
      const equal = want !== null && outV !== null ? (name === "anthropic-beta" ? same(want, betaList(outV)) : same(want, outV)) : null;
      row("pass", equal, (want === null) === (outV === null) && equal !== false);
    } else if (TRANSPORT.has(name) && outV !== null) row("transport", null, true);
    else if (outV === null) row("dropped", null, true);
    else row("unexplained", null, false);
  }
  // The carrier's token (after any `Bearer `) must not appear in any outbound value.
  const tokens = CARRIERS.flatMap((c) => values(inbound[c]) ?? []).map((v) => v.replace(/^Bearer\s+/i, "")).filter((t) => t.length > 0);
  const sent = Object.values(outbound).flatMap((v) => values(v) ?? []);
  const carrierRemoved = tokens.every((t) => !sent.some((v) => v.includes(t)));
  const fixture = route.fixtures?.qualificationUserAgent;
  const ua = (h: IncomingHttpHeaders): boolean | null => (fixture === undefined ? null : h["user-agent"] === fixture);
  const userAgent = { inbound: ua(inbound), outbound: ua(outbound) };
  return {
    rows,
    dropped: rows.filter((r) => r.inbound && r.rule !== "pass").map((r) => r.name),
    unexplained: rows.filter((r) => r.rule === "unexplained").map((r) => r.name),
    carrierRemoved,
    userAgent,
    pass: rows.every((r) => r.ok) && carrierRemoved && userAgent.inbound !== false && userAgent.outbound !== false,
  };
}

const FIELD = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
/** Object key paths to depth two (`metadata.user_id`); array contents and their keys are payload and are not walked. */
function fieldPaths(body: unknown): Set<string> {
  const out = new Set<string>();
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(body)) return out;
  const name = (k: string): string => (FIELD.test(k) ? k : "<unnamed>");
  for (const [k, v] of Object.entries(body)) {
    out.add(name(k));
    if (isObject(v)) for (const k2 of Object.keys(v)) out.add(`${name(k)}.${name(k2)}`);
  }
  return out;
}
const parse = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
};

/** Body field names the gateway dropped from, or added to, a JSON request. Names only, to depth two. */
export function bodyFieldChanges(inbound: Buffer, outbound: Buffer): { dropped: string[]; added: string[] } {
  const a = fieldPaths(parse(inbound));
  const b = fieldPaths(parse(outbound));
  return { dropped: [...a].filter((p) => !b.has(p)).sort(), added: [...b].filter((p) => !a.has(p)).sort() };
}

/**
 * What a capture exercises. client: the genuine client calls the route. credit-fallback: the client calls the provider's
 * subscription Messages route (the trigger), the stub answers both logins with a synthetic plan limit, and the gateway's one
 * credit attempt is the route (an internal route, no local path). owner-check: no client; one admin press of the route (an
 * owner read, no local path).
 */
export type Scenario = "client" | "credit-fallback" | "owner-check";

/** One vendor request a call caused, compared against the operation it was meant for. */
export interface AttemptEvidence {
  operation: string;
  /** The stub saw that operation's signed method, path and query. */
  target: boolean;
  headers: HeaderComparison;
  body: { dropped: string[]; added: string[] };
}

/**
 * One call as the harness saw it. `call` is `METHOD <route id>`, `METHOD unlisted <path>` with ID-like segments masked, or
 * `POST <route id> (owner press)`.
 */
export interface CallEvidence {
  call: string;
  /** relayed: it reached the vendor stub; refused: the gateway answered itself. */
  outcome: "relayed" | "refused";
  status: number;
  /** The gateway's fixed refusal code, when it refused. */
  refusal: string | null;
  /** Each vendor request the call caused, in order. */
  attempts: AttemptEvidence[];
}

/** A scenario's own pass condition, as a name and a boolean (never a value). */
export interface ScenarioCheck { name: string; ok: boolean }

/** The call name of an owner press of `route`. */
export const ownerPressCall = (route: Route): string => `POST ${route.id} (owner press)`;

/** The call a scenario is about, and how many vendor requests each of them must cause. */
export function expectedCall(scenario: Scenario, route: Route, trigger: Route | null): { call: string; attempts: number } {
  if (scenario === "owner-check") return { call: ownerPressCall(route), attempts: 1 };
  if (scenario === "credit-fallback") {
    if (!trigger) throw new Error("a credit-fallback capture needs its trigger route");
    return { call: `${trigger.method} ${trigger.id}`, attempts: 3 };
  }
  return { call: `${route.method} ${route.id}`, attempts: 1 };
}

export interface EvidenceInput {
  route: Route;
  scenario: Scenario;
  /** credit-fallback: the subscription route the client called. Null otherwise. */
  trigger: Route | null;
  clientVersion: string;
  imageDigest: string;
  profileSha256: string;
  contractSha256: string;
  date: string;
  /** Vendor stub requests before the client started (or the press): must be 0 (no startup calls). */
  idleUpstream: number;
  /** The client's exit code, null for a signal. Not used by owner-check, which runs no client. */
  clientExit: number | null;
  calls: CallEvidence[];
  /** The scenario's own checks (credit-fallback, owner-check); empty for client. */
  checks: ScenarioCheck[];
}

/**
 * Whether a capture passes S §9 step 2: no startup call, the scenario's call happened, every one of them was relayed with exactly
 * its number of vendor requests, each to its operation's signed target with a passing comparison, and every scenario check
 * holds. client and credit-fallback also need the client to exit 0, and any other call at most one vendor request; owner-check
 * needs exactly one press and nothing else. Refused calls to other paths (side calls) are listed, not failed: step 3 decides
 * whether the client needs them.
 */
export function capturePasses(e: Pick<EvidenceInput, "route" | "scenario" | "trigger" | "idleUpstream" | "clientExit" | "calls" | "checks">): boolean {
  const want = expectedCall(e.scenario, e.route, e.trigger);
  const own = e.calls.filter((c) => c.call === want.call);
  const ownPass = own.length > 0 && own.every((c) => c.outcome === "relayed" && c.attempts.length === want.attempts && c.attempts.every((a) => a.target && a.headers.pass));
  const others = e.calls.filter((c) => c.call !== want.call);
  const rest = e.scenario === "owner-check" ? own.length === 1 && others.length === 0 : e.clientExit === 0 && others.every((c) => c.attempts.length <= 1);
  return e.idleUpstream === 0 && ownPass && rest && e.checks.every((c) => c.ok);
}

const yes = (b: boolean | null): string => (b === null ? "–" : b ? "yes" : "no");
const list = (xs: readonly string[]): string => (xs.length ? xs.map((x) => `\`${x}\``).join(", ") : "none");

/** The per-case gate of S §9's table that applies to this route, as unchecked owner boxes. */
function perCase(route: Route): string[] {
  const rows: string[] = [];
  if (route.provider === "anthropic" && route.class === "subscription") {
    rows.push(
      "Extra usage is off on both Ultra accounts, checked before any live task (owner reported it off on 2026-12-12; check again now)",
      "Two signed qualification fixtures reverse the label order; each real setup token is exercised first",
      "Unified rate-limit headers are present, and turn two of a cacheable prompt shows `cache_read_input_tokens > 0`",
      "Attribution (its own first block) and the approved betas are preserved",
    );
  }
  if (route.provider === "anthropic" && route.class === "credit") {
    rows.push(
      "Real SDK structured output and the workspace debit are qualified separately",
      "Two synthetic limits and a credit success are exercised with stubs only",
      "With real dual limits in isolation, the one CLI credit attempt shows the workspace charge, no OAuth beta, the same body and three linked attempts; without that evidence the fallback stays disabled",
    );
  }
  if (route.provider === "openai") rows.push("Account selection, native JSON refresh and the named limit headers/events are confirmed", "The actual status operation is captured");
  if (route.provider === "grok") rows.push("Shell command, base, both marks and compression are checked on small and large requests", "The billing command is exercised; a genuine read gives a paid-plan signal if inference lacks one");
  if (route.provider === "meta") rows.push("S §5.4 applied exactly: genuine attestation, no stored-response dependency, subscription billing and `response.subscription_usage`; any failed prerequisite means Muse is unsupported");
  if (route.provider === "antigravity") rows.push("Linux sandbox with the §5.4 settings", "Each non-inference row refused in turn; only the required ones kept", "The refresh registration is captured", "Subscription billing is confirmed from the quota summary");
  if (route.shape.kind === "usage") rows.push("The exact read, grant, path and projection are qualified separately: a CLI read emits its request and works with the reduced reply; an owner check runs through isolated admin only, one GET and zero follow-ups");
  return rows;
}

/**
 * The redacted evidence file of S §9 step 6, stored by the owner at
 * `.council/research/gateway-proxy/qualifications/<provider>/<operation>/<image-sha>.md`. Names, booleans and fixed codes only.
 */
export function evidenceMarkdown(e: EvidenceInput): string {
  const r = e.route;
  const passed = capturePasses(e);
  const out: string[] = [
    `# Qualification evidence: ${r.provider} / ${r.id}`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Provider | ${r.provider} |`,
    `| Operation | \`${r.id}\` (${r.method}, ${r.class}, client \`${r.client}\`) |`,
    `| Client version | \`${e.clientVersion}\` |`,
    `| Gateway image | \`${e.imageDigest}\` |`,
    `| Launch profile SHA-256 | \`${e.profileSha256}\` |`,
    `| Contract SHA-256 | \`${e.contractSha256}\` |`,
    `| Capture date | ${e.date} |`,
    `| Scenario | ${e.scenario}${e.trigger ? ` (client calls \`${e.trigger.id}\`)` : ""} |`,
    `| Vendor requests before the client ran | ${e.idleUpstream} |`,
    `| Client exit code | ${e.scenario === "owner-check" ? "no client" : (e.clientExit ?? "signal")} |`,
    `| Step 2 capture verdict | ${passed ? "pass" : "FAIL"} |`,
    "",
    "This file holds header names, presence and equality results, body field names and fixed outcome codes. It holds no header",
    "value, body or credential. The capture ran the genuine client (owner-check: one admin press, no client) against an",
    "owner-controlled TLS stub with synthetic credentials and a synthetic erasure attestation: it proves the gateway's header and",
    "field handling for this client, not billing, limits, refresh or the vendor's acceptance (steps 3–5 below).",
    "",
    "## Calls (step 2)",
    "",
    "| # | Call | Outcome | Status | Refusal | Upstream requests | Headers |",
    "|---|---|---|---|---|---|---|",
    ...e.calls.map((c, i) => `| ${i + 1} | \`${c.call}\` | ${c.outcome} | ${c.status} | ${c.refusal ?? "–"} | ${c.attempts.length} | ${c.attempts.length ? (c.attempts.every((a) => a.target && a.headers.pass) ? "pass" : "FAIL") : "–"} |`),
  ];
  if (e.checks.length) out.push("", "## Scenario checks", "", "| Check | OK |", "|---|---|", ...e.checks.map((c) => `| ${c.name} | ${c.ok ? "yes" : "NO"} |`));
  for (const [i, c] of e.calls.entries()) {
    for (const [j, a] of c.attempts.entries()) {
      const h = a.headers;
      out.push(
        "",
        `### Call ${i + 1}${c.attempts.length > 1 ? `, attempt ${j + 1}` : ""}: \`${c.call}\` → \`${a.operation}\``,
        "",
        `- Reached the operation's signed target: ${yes(a.target)}`,
        "",
        "| Header | Rule | Inbound | Outbound | Equal | OK |",
        "|---|---|---|---|---|---|",
        ...h.rows.map((row) => `| \`${row.name}\` | ${row.rule} | ${yes(row.inbound)} | ${yes(row.outbound)} | ${yes(row.equal)} | ${row.ok ? "yes" : "NO"} |`),
        "",
        `- Carrier removed: ${yes(h.carrierRemoved)}`,
        `- User-Agent equals the signed \`fixtures.qualificationUserAgent\`: inbound ${yes(h.userAgent.inbound)}, outbound ${yes(h.userAgent.outbound)}`,
        `- Dropped inbound headers: ${list(h.dropped)}`,
        `- Unexplained outbound headers: ${list(h.unexplained)}`,
        `- Dropped body fields: ${list(a.body.dropped)}`,
        `- Added body fields: ${list(a.body.added)}`,
      );
    }
  }
  const box = (s: string): string => `- [ ] ${s}`;
  out.push(
    "",
    "## Owner checks (S §9 steps 3–5)",
    "",
    "Step 3, live:",
    box("The candidate vendor destination is restored; only the run key is present in the sandbox"),
    box("The owner's actual login completes a multi-turn coding task with a local tool, a large request and a stream"),
    box("Refusals and hidden client retries are inspected"),
    box("Every call, side calls and usage commands included, is inventoried below as relayed, disabled locally or refused; no required feature silently disappears"),
    "",
    "| Call | Relayed / disabled locally / refused | Why |",
    "|---|---|---|",
    "| | | |",
    "",
    "Step 4, billing:",
    box("A limit signal is seen on this credential, with independent owner-side evidence where it is ambiguous"),
    box("Overage and paid balances are checked separately (a throttle, a successful task or a cache hit alone proves nothing)"),
    "",
    "Step 5, refresh and custody:",
    box(r.kind === "setup" || r.kind === "credit" || r.kind === "muse-subscription" ? "Exemption recorded: this grant kind does not renew" : "A real refresh is forced once with the signed `fixtures.forceRefreshOnce`; the successor is durable before use; the gateway restarts and a second task completes with it"),
    box("Provisioning erasure is verified (files, keyring entries, no other refresher, a fresh local check finds no login)"),
    "",
    "## Per-case gate (S §9 table)",
    "",
    ...perCase(r).map(box),
    "",
    "## Enablement",
    "",
    "This evidence and its `qualified` record enable nothing. The route becomes `on` only through a new owner-signed policy commit",
    "carrying the record, with `qualified.imageDigest` equal to the running image and `qualified.contractSha256` equal to the route's",
    "contract. Any change to the client, image, launch profile or contract needs a new qualification.",
    "",
  );
  return out.join("\n");
}

/** The `qualified` record to paste into the signed policy (S §3.3): the contract hash and the evidence file's digest. */
export function qualifiedRecord(route: Route, refresh: Refresh | null, q: { date: string; version: string; imageDigest: string; profileSha256: string; artifact: string; markdown: string | Buffer; userAgent?: string }): Qualified {
  return {
    date: q.date, version: q.version, imageDigest: q.imageDigest, profileSha256: q.profileSha256,
    contractSha256: contractSha256(route, refresh), artifact: q.artifact, sha256: sha256(q.markdown),
    ...(q.userAgent === undefined ? {} : { userAgent: q.userAgent }),
  };
}

/** The owner's / installer's check: the record names this route's contract and these evidence bytes. */
export function checkEvidence(route: Route, refresh: Refresh | null, qualified: Qualified, markdownBytes: Buffer): { ok: boolean; contract: boolean; evidence: boolean } {
  const contract = qualified.contractSha256 === contractSha256(route, refresh);
  const evidence = qualified.sha256 === sha256(markdownBytes);
  return { ok: contract && evidence, contract, evidence };
}

/**
 * Every placeholder a launch profile may use. The substrate's adapters render their sandbox launch from the profile with these,
 * and the capture harness renders the same profile with its loopback values, so what is qualified is what is launched.
 */
export const PROFILE_VARS = [
  "BLACKSAND_RUN_KEY", // the run key
  "BLACKSAND_BASE_URL", // the gateway's HTTPS data base
  "BLACKSAND_PROXY_URL", // the CONNECT proxy, run key included
  "BLACKSAND_NO_PROXY", // what is reached directly (the gateway)
  "BLACKSAND_GATEWAY_NAME", // the gateway's name
  "BLACKSAND_CA_FILE", // the CA that verifies the gateway
  "BLACKSAND_HOME", // the agent's HOME
  "BLACKSAND_INPUTS", // the directory holding the profile's files, the prompt and the CA
  "BLACKSAND_TOOLS", // the client image's mount (its bin/ goes first on PATH)
  "BLACKSAND_DEADLINE", // the run's deadline, RFC 3339
  "BLACKSAND_MODEL", // the granted model
] as const;
export type ProfileVar = (typeof PROFILE_VARS)[number];
/** A launch profile: the environment and the input files (agent.sh, the entry point, among them) with `${PLACEHOLDER}`s. */
export interface LaunchProfile { env: Record<string, string>; files: Record<string, string> }

/** An owner read runs no client: its profile is empty, the same for the capture and the installer (one definition). */
export const OWNER_READ_PROFILE: LaunchProfile = Object.freeze({ env: Object.freeze({}), files: Object.freeze({}) }) as LaunchProfile;

const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const KNOWN = new Set<string>(PROFILE_VARS);

/**
 * Fill a template's placeholders in one pass (a value is never rescanned). An unknown placeholder, or a known one `vars` doesn't
 * supply, throws: nothing is silently left unrendered. Shell references in a template are written `$NAME`, never `${NAME}`.
 */
export function renderTemplate(template: string, vars: Readonly<Partial<Record<ProfileVar, string>>>): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    if (!KNOWN.has(name)) throw new Error(`the launch profile uses unknown placeholder \${${name}}`);
    const value = vars[name as ProfileVar];
    if (value === undefined) throw new Error(`the launch profile's \${${name}} has no value here`);
    return value;
  });
}

/** Render a whole profile, env and files. */
export function renderProfile(profile: LaunchProfile, vars: Readonly<Partial<Record<ProfileVar, string>>>): LaunchProfile {
  const each = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, renderTemplate(v, vars)]));
  return { env: each(profile.env), files: each(profile.files) };
}

/**
 * A canonical hash of a client launch profile: the env and files a substrate adapter renders, with secrets as `${NAME}`
 * placeholders. Throws if any of `secrets` appears in it, so a rendered secret is never hashed into a signed record.
 */
export function profileSha256(profile: unknown, secrets: readonly string[] = []): string {
  const text = canonical(profile);
  if (secrets.some((s) => s.length > 0 && text.includes(s))) throw new Error("the launch profile contains a secret: hash the template, not the rendered profile");
  return sha256(text);
}
