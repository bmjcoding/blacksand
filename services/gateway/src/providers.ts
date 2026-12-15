// The compiled operation catalogue (spec §5.1): every vendor operation the gateway knows how to carry, by provider, method and
// upstream path, with the body protocol it is checked against, what kind of call it is, and which meter and quota parser read its
// answer. Policy narrows this table and pins exact destinations; a route whose upstream URL has no entry here is refused at load,
// so a signed policy cannot point an operation at an endpoint whose body the gateway has no checker for. These are candidate
// contracts until §9 qualification passes for each.
import type { Protocol } from "./wire.ts";

/** `model`: inference, metered. `usage`: a quota read (a CLI read with a local path, or an owner check without one). `side`: a non-inference call a CLI makes. */
export type OperationKind = "model" | "usage" | "side";

export interface OperationShape {
  protocol: Protocol;
  kind: OperationKind;
  /** Which usage meter reads the answer. */
  meter: "messages" | "responses" | null;
  /** Which passive quota parser reads the answer's headers and events. */
  quota: "claude" | "codex" | "grok" | null;
  /**
   * The typed projection the answer is rebuilt into: usage reads (quota.ts) and the side calls a genuine client makes before
   * its first model call (projections.ts). Null: the reply is relayed as guarded.
   */
  projection: "codex-usage" | "grok-billing" | "codex-models" | "list-models" | "agy-models" | "userinfo" | "cloudcode-side" | null;
}

/** An exact query string, or a pattern for a query the client fills in itself (Codex's own `client_version`). */
type Query = string | RegExp;
interface Entry { provider: string; method: "GET" | "POST"; path: string; queries: readonly Query[]; shape: OperationShape }

const model = (protocol: Protocol, meter: OperationShape["meter"], quota: OperationShape["quota"]): OperationShape => ({ protocol, kind: "model", meter, quota, projection: null });
const usage = (projection: OperationShape["projection"]): OperationShape => ({ protocol: "empty", kind: "usage", meter: null, quota: null, projection });
const side = (protocol: Protocol, projection: OperationShape["projection"] = null): OperationShape => ({ protocol, kind: "side", meter: null, quota: null, projection });

/**
 * Antigravity's Cloud Code non-inference methods (S §5.4). Each was called by genuine `agy` 1.5.29 before its first generate
 * (the owner's relay test, and the k3s run's capture); without them it stops "Eligibility check failed". Their reply shapes are
 * not captured yet, so they are rebuilt with identity fields removed (`cloudcode-side`) until §9 names their typed fields;
 * `fetchAvailableModels` lists only the run's granted models.
 */
const CLOUD_CODE_SIDE: [string, OperationShape["projection"]][] = [
  ["loadCodeAssist", "cloudcode-side"], ["fetchAdminControls", "cloudcode-side"], ["fetchUserInfo", "cloudcode-side"], ["fetchAvailableModels", "agy-models"],
  ["retrieveUserQuotaSummary", "cloudcode-side"], ["listExperiments", "cloudcode-side"], ["writeTrajectoryAcls", "cloudcode-side"],
];

export const OPERATION_TABLE: readonly Entry[] = [
  { provider: "anthropic", method: "POST", path: "/v1/messages", queries: ["", "?beta=true"], shape: model("messages", "messages", "claude") },
  { provider: "openai", method: "POST", path: "/backend-api/codex/responses", queries: [""], shape: model("responses", "responses", "codex") },
  { provider: "openai", method: "GET", path: "/backend-api/wham/usage", queries: [""], shape: usage("codex-usage") },
  { provider: "openai", method: "GET", path: "/api/codex/usage", queries: [""], shape: usage("codex-usage") },
  // Codex's own models request (k3s fixes F5: no local catalog): the run's granted models, the typed fields Codex reads.
  { provider: "openai", method: "GET", path: "/backend-api/codex/models", queries: [/^\?client_version=[0-9][0-9A-Za-z.+-]{0,63}$/], shape: side("empty", "codex-models") },
  { provider: "grok", method: "POST", path: "/v1/responses", queries: [""], shape: model("responses", "responses", "grok") },
  { provider: "grok", method: "GET", path: "/v1/billing", queries: ["?format=credits"], shape: usage("grok-billing") },
  // Grok Build lists models before anything else and quits without them (k3s run): granted models only.
  { provider: "grok", method: "GET", path: "/v1/models", queries: [""], shape: side("empty", "list-models") },
  { provider: "meta", method: "POST", path: "/v1/responses", queries: [""], shape: model("responses", "responses", null) },
  // Muse Code fetches its catalog at the origin root, outside its /v1 base (k3s run): granted models only.
  { provider: "meta", method: "GET", path: "/muse-code/models", queries: [""], shape: side("empty", "list-models") },
  { provider: "antigravity", method: "POST", path: "/v1internal:streamGenerateContent", queries: ["?alt=sse"], shape: model("cloudcode", null, null) },
  { provider: "antigravity", method: "POST", path: "/v1internal:generateContent", queries: [""], shape: model("cloudcode", null, null) },
  ...CLOUD_CODE_SIDE.map(([method, projection]): Entry => ({ provider: "antigravity", method: "POST", path: `/v1internal:${method}`, queries: [""], shape: side("cloudcode", projection) })),
  { provider: "antigravity", method: "GET", path: "/v1alpha:fetchConfig", queries: [""], shape: side("empty", "cloudcode-side") },
  // agy's own userinfo call (USER_INFO_OVERRIDE_URL): only the account's opaque id, never its email or profile.
  { provider: "antigravity", method: "GET", path: "/oauth2/v2/userinfo", queries: [""], shape: side("empty", "userinfo") },
];

/** The compiled shape for a provider's upstream method, path and query, or null when the gateway has no checker for it. */
export function operationShape(provider: string, method: string, path: string, search: string): OperationShape | null {
  return OPERATION_TABLE.find((e) => e.provider === provider && e.method === method && e.path === path && e.queries.some((q) => (typeof q === "string" ? q === search : q.test(search))))?.shape ?? null;
}
