// The admin plane (spec §8.3, addendum §2–3): the owner's bearer only, on a loopback listener or a private Unix socket. It reads the
// catalogue, usage, limits and records of every issuer; kills any run or session; is the only path that restores a session kill;
// suspends and resumes whole issuers (issuers.ts); and holds every grant-custody action (import, delete, activate, suspend,
// resume) and the owner's "check now". It never edits
// policy: the owner changes policy by signed commit and a new verified release. Where its protection ends: the owner bearer is the
// installation's most powerful secret short of the host; whoever holds it can import or delete logins.
import type http from "node:http";
import type { Gateway } from "./context.ts";
import { ID_PATTERN } from "./ed25519-jwt.ts";
import { idParam, jsonBody, killReason, pageQuery, recordsPage, usagePage } from "./control.ts";
import { Refusal, sendJson } from "./http.ts";
import type { NativeRelay } from "./native.ts";
import type { Provider } from "./policy.ts";
import { PROVIDERS } from "./policy.ts";
import { ownerCheck } from "./quota.ts";
import type { ParsedRecord } from "./records.ts";

export interface AdminOptions {
  gw: Gateway;
  native: NativeRelay;
  /** Saturating counts of each refusal code since start, for the catalogue's unsupported-field/beta counters. */
  refusals: ReadonlyMap<string, number>;
}

const provider = (raw: string): Provider => {
  if (!(PROVIDERS as readonly string[]).includes(raw)) throw new Refusal(404, "not_found", "Unknown provider.");
  return raw as Provider;
};
const label = (raw: string): string => {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(raw)) throw new Refusal(400, "invalid_id", "The label is not valid.");
  return raw;
};

function catalogue(o: AdminOptions) {
  const { gw } = o;
  return {
    policyId: gw.policy.policyId,
    policySha256: gw.policySha256,
    imageDigest: gw.imageDigest,
    qualifyIssuer: gw.policy.qualifyIssuer,
    providers: [...gw.policy.providers.values()].map((p) => ({
      provider: p.provider,
      acknowledgement: p.acknowledgement,
      creditAcknowledgement: p.creditAcknowledgement,
      reserved: p.reserved,
      quotaCheck: p.quotaCheck,
      creditFallback: p.creditFallback,
      routes: [...p.routes.values()].map((r) => ({ id: r.id, state: r.route, class: r.class, client: r.client, method: r.method, path: r.path, qualified: r.qualified ? { date: r.qualified.date, version: r.qualified.version, contractSha256: r.qualified.contractSha256, sha256: r.qualified.sha256 } : null })),
      credentials: gw.grants.catalogue().filter((g) => g.provider === p.provider),
    })),
    counters: { "unsupported-field": o.refusals.get("unsupported-field") ?? 0, "unsupported-beta": o.refusals.get("unsupported-beta") ?? 0 },
  };
}

/** The admin filters: issuer, run, session and provider, scoped before aggregation. */
function filterOf(url: URL): (r: ParsedRecord) => boolean {
  const want = { iss: url.searchParams.get("issuer"), run: url.searchParams.get("run"), session: url.searchParams.get("session"), provider: url.searchParams.get("provider") };
  for (const [k, v] of Object.entries(want)) if (v !== null && !ID_PATTERN.test(v)) throw new Refusal(400, "invalid_request", `${k} is not valid.`);
  return (r) => (want.iss === null || r.iss === want.iss) && (want.run === null || r.run === want.run) && (want.session === null || r.session === want.session) && (want.provider === null || r.provider === want.provider);
}

export async function handleAdmin(o: AdminOptions, request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<void> {
  const { gw } = o;
  const method = request.method ?? "";
  const path = url.pathname;
  if (method === "GET" && path === "/admin/v1/providers") return sendJson(response, 200, catalogue(o));
  // Git custody (addendum §4): import a label's App key, delete it, list labels. Never material in a reply or a log.
  if (path === "/admin/v1/git/credentials" || path.startsWith("/admin/v1/git/credentials/")) {
    if (!gw.git) throw new Refusal(404, "not_found", "Git is off on this gateway.");
    if (method === "GET" && path === "/admin/v1/git/credentials") return sendJson(response, 200, { labels: gw.git.list() });
    const label = /^\/admin\/v1\/git\/credentials\/([a-z][a-z0-9-]{0,30})$/.exec(path)?.[1];
    if (!label) throw new Refusal(404, "not_found", "No such Git credential route.");
    if (method === "POST") return sendJson(response, 200, gw.git.import(label, await jsonBody(request, false)));
    if (method === "DELETE") return sendJson(response, 200, gw.git.delete(label));
    throw new Refusal(405, "method_not_allowed", "Use GET, POST or DELETE.");
  }
  if (method === "GET" && path === "/admin/v1/records") {
    // Addendum §4: the owner alone may add the fetch URL back, with exactly one `includePrivate=1`.
    const opt = url.searchParams.getAll("includePrivate");
    if (opt.length > 1 || (opt.length === 1 && opt[0] !== "1")) throw new Refusal(400, "invalid_request", "includePrivate takes the one value 1, once.");
    const rest = new URL(url);
    rest.searchParams.delete("includePrivate");
    return sendJson(response, 200, recordsPage(gw.records, pageQuery(rest), filterOf(rest), opt.length === 1));
  }
  if (method === "GET" && path === "/admin/v1/usage") return sendJson(response, 200, usagePage(gw.records, pageQuery(url), filterOf(url), gw.runs.orphans));
  if (method === "GET" && path === "/admin/v1/limits") return sendJson(response, 200, { limits: o.native.limits() });

  const standing = /^\/admin\/v1\/issuers\/([^/]+)\/(suspend|resume)$/.exec(path);
  if (standing) {
    if (method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
    const iss = idParam(standing[1]!, "issuer");
    if (!gw.policy.principals.has(iss)) throw new Refusal(404, "not_found", "Unknown issuer.");
    const body = await jsonBody(request, false);
    return sendJson(response, 200, standing[2] === "suspend" ? await gw.issuers.suspend(iss, body) : await gw.issuers.resume(iss, body));
  }

  const kill = /^\/admin\/v1\/issuers\/([^/]+)\/(runs|sessions)\/([^/]+)\/(kill|restore)$/.exec(path);
  if (kill) {
    if (method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
    const iss = idParam(kill[1]!, "issuer");
    if (!gw.policy.principals.has(iss)) throw new Refusal(404, "not_found", "Unknown issuer.");
    const id = idParam(kill[3]!, kill[2] === "runs" ? "run" : "session");
    if (kill[4] === "restore") {
      if (kill[2] !== "sessions") throw new Refusal(404, "not_found", "Only a session kill can be restored.");
      await jsonBody(request, true);
      try {
        gw.runs.restoreSession(iss, id);
      } catch {
        throw new Refusal(503, "state_unavailable", "The restore could not be made durable, so the session is still killed.");
      }
      return sendJson(response, 200, { ok: true, killed: false });
    }
    const reason = killReason(await jsonBody(request, true));
    const durable = kill[2] === "runs" ? gw.runs.killRun(iss, id, "owner", reason) : gw.runs.killSession(iss, id, "owner", reason);
    if (!durable) throw new Refusal(503, "state_unavailable", "The kill is in force in memory but could not be made durable.");
    return sendJson(response, 200, { ok: true, killed: true });
  }

  const cred = /^\/admin\/v1\/providers\/([^/]+)\/credentials(?:\/([^/]+)(?:\/(activate|suspend|resume|quota-check))?)?$/.exec(path);
  if (cred) {
    const p = provider(cred[1]!);
    if (cred[2] === undefined) {
      if (method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
      const body = await jsonBody(request, false);
      if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).sort().join(",") !== "label,material") throw new Refusal(400, "invalid_request", "The body is {label, material}.");
      const b = body as { label: unknown; material: unknown };
      if (typeof b.label !== "string") throw new Refusal(400, "invalid_request", "label must be a string.");
      return sendJson(response, 200, gw.grants.import(p, label(b.label), b.material));
    }
    const l = label(cred[2]);
    const action = cred[3];
    if (action === undefined) {
      if (method !== "DELETE") throw new Refusal(405, "method_not_allowed", "Use DELETE.");
      gw.grants.remove(p, l);
      return sendJson(response, 200, { ok: true });
    }
    if (method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
    if (action === "activate") return sendJson(response, 200, gw.grants.activate(p, l, await jsonBody(request, false)));
    if (action === "suspend") {
      await jsonBody(request, true);
      gw.grants.suspend(p, l);
      return sendJson(response, 200, { ok: true });
    }
    if (action === "resume") {
      await jsonBody(request, true);
      gw.grants.resume(p, l);
      return sendJson(response, 200, { ok: true });
    }
    await jsonBody(request, true);
    return sendJson(response, 200, await ownerCheck(gw, p, l));
  }
  throw new Refusal(404, "not_found", "Unknown admin route.");
}
