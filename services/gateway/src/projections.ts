// Typed projections of the side calls a genuine CLI makes before its first model call (spec §5.3 "rebuild replies from listed
// model IDs and required typed settings"; k3s run F5, F7–F9). A reply is never relayed as the vendor sent it: model lists keep
// only the run's granted models, and each kept entry only the fields a client reads; userinfo keeps the opaque account id;
// Cloud Code side replies, whose shapes §9 has not captured yet, are rebuilt with every identity-looking field removed.
// Where its protection ends: the field lists below are what the pinned clients needed in the k3s run; a new client version may
// need more (its requalification shows it) and an identity field under an unexpected name is not recognized.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const primitive = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v);
const flat = (v: unknown): boolean => primitive(v) || (Array.isArray(v) && v.every(primitive));

/**
 * What Codex 0.165–0.177 requires of each model entry (k3s run, found by iteration), and `base_instructions` /
 * `model_messages` as the vendor sent them: Codex's own instructions, never text the gateway wrote.
 */
const CODEX_MODEL_FIELDS = [
  "slug", "display_name", "description", "supported_reasoning_levels", "default_reasoning_level", "shell_type", "visibility", "supported_in_api",
  "priority", "support_verbosity", "default_verbosity", "truncation_policy", "experimental_supported_tools", "apply_patch_tool_type",
  "base_instructions", "model_messages", "context_window", "reasoning_summary_format", "supports_parallel_tool_calls",
];

/**
 * Personal identity fields removed from any Cloud Code side reply: the owner's email, personal names, photo and phone. Generic
 * keys such as `name` stay (experiments, tiers and models use them); that is where this protection ends.
 */
const IDENTITY = /^(e-?mails?|email_?address(es)?|user_?email|given_?name|family_?name|full_?name|picture|photo_?url|avatar_?url|phone(_?number)?)$/i;

function scrub(v: unknown, depth = 0): unknown {
  if (depth > 16) return null;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !IDENTITY.test(k)).map(([k, x]) => [k, scrub(x, depth + 1)]));
}

const idOf = (m: Json): string | null => {
  for (const key of ["slug", "id", "model", "name"]) if (typeof m[key] === "string") return m[key] as string;
  return null;
};

/**
 * agy's `fetchAvailableModels` (proto JSON): `models` is a map keyed by model id (k3s run 2), and the default, the sort groups
 * and every `*ModelIds` list name models too. Each keeps granted models only, so agy never picks one the gateway refuses; a
 * default that is not granted is removed. Other top-level fields pass after the identity scrub.
 */
function agyModels(reply: Json, allow: (id: string | null) => boolean): Json {
  const ids = (v: unknown): unknown => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && allow(x)) : undefined);
  if (isObject(reply.models)) reply.models = Object.fromEntries(Object.entries(reply.models).filter(([name]) => allow(name)));
  else if (Array.isArray(reply.models)) reply.models = reply.models.filter((m) => isObject(m) && allow(idOf(m)));
  else delete reply.models;
  for (const [key, value] of Object.entries(reply)) {
    if (/ModelIds$/.test(key)) {
      const kept = ids(value);
      if (kept === undefined) delete reply[key];
      else reply[key] = kept;
    } else if (/ModelId$/.test(key) && !(typeof value === "string" && allow(value))) delete reply[key];
  }
  if (Array.isArray(reply.agentModelSorts)) {
    reply.agentModelSorts = reply.agentModelSorts.filter(isObject).map((sort) => ({
      ...sort,
      groups: Array.isArray(sort.groups) ? sort.groups.filter(isObject).map((g) => ({ ...g, modelIds: ids(g.modelIds) ?? [] })) : [],
    }));
  }
  if (Array.isArray(reply.groupedModels) || isObject(reply.groupedModels)) delete reply.groupedModels; // shape not captured: never relayed
  return reply;
}

/** Rebuild a side reply into its projection. `granted` are the run's granted native model IDs for this provider. */
export function projectSide(projection: "codex-models" | "list-models" | "agy-models" | "userinfo" | "cloudcode-side", body: unknown, granted: readonly string[]): Json {
  const allow = (id: string | null): boolean => id !== null && granted.includes(id);
  if (projection === "codex-models") {
    const models = isObject(body) && Array.isArray(body.models) ? body.models : [];
    return { models: models.filter((m): m is Json => isObject(m) && allow(typeof m.slug === "string" ? m.slug : null)).map((m) => Object.fromEntries(CODEX_MODEL_FIELDS.filter((f) => Object.hasOwn(m, f)).map((f) => [f, m[f]]))) };
  }
  if (projection === "list-models") {
    // Grok (`data`) and Muse (`models`) list shapes; each kept entry keeps its flat typed fields only, no nested objects.
    const key = isObject(body) && Array.isArray(body.data) ? "data" : "models";
    const list = isObject(body) && Array.isArray(body[key]) ? (body[key] as unknown[]) : [];
    const kept = list.filter((m): m is Json => isObject(m) && allow(idOf(m))).map((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => flat(v))));
    return { ...(isObject(body) && typeof body.object === "string" ? { object: body.object } : {}), [key]: kept };
  }
  if (projection === "agy-models") return agyModels(scrub(isObject(body) ? body : {}) as Json, allow);
  if (projection === "userinfo") return isObject(body) && typeof body.id === "string" ? { id: body.id } : {};
  return scrub(isObject(body) ? body : {}) as Json;
}
