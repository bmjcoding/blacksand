// The upstream table, ci/upstreams.json: every upstream Blacksand tracks, and where each one's pin lives
// (docs/decisions/0003-update-pipeline.md). "Every upstream" means every row; its test fails when a pin stops
// resolving, so the table can't drift from the files it names.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Since the provider lane no server moves an upstream by itself: the signer or the owner does.
export const MOVERS = ["signer", "owner"];
const KINDS = ["git-tags", "npm", "vendor"];

/** The table's rows, checked for shape: { name, releases: { kind, where, pattern? }, pin, moves, installs }. */
export function readUpstreams(root = ROOT) {
  const table = JSON.parse(fs.readFileSync(path.join(root, "ci", "upstreams.json"), "utf8"));
  if (table?.version !== 1 || !Array.isArray(table.upstreams)) throw new Error("ci/upstreams.json: needs version 1 and an upstreams list");
  const names = new Set();
  for (const row of table.upstreams) {
    const where = `ci/upstreams.json: ${row?.name ?? "a row"}`;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(row?.name ?? "") || names.has(row.name)) throw new Error(`${where}: a name must be unique, lowercase`);
    names.add(row.name);
    if (!KINDS.includes(row.releases?.kind) || typeof row.releases?.where !== "string") throw new Error(`${where}: releases needs a kind (${KINDS.join(", ")}) and where`);
    if (!MOVERS.includes(row.moves)) throw new Error(`${where}: moves is one of ${MOVERS.join(", ")}`);
    if (typeof row.installs !== "string" || !row.installs) throw new Error(`${where}: installs names the client`);
    if (typeof row.pin?.file !== "string" || (typeof row.pin.json !== "string") === (typeof row.pin.regex !== "string")) throw new Error(`${where}: a pin is { file, json } or { file, regex }`);
    if ("awaiting" in row.pin && (typeof row.pin.awaiting !== "string" || !row.pin.awaiting || row.pin.file !== "tooling/blacksand-t3/pin.json" || !row.pin.json?.startsWith("providers."))) throw new Error(`${where}: only a provider pin may be awaiting its first writer, and it says who`);
  }
  return table.upstreams;
}

/**
 * What `pin` names in the repository at `root`, as text; throws when it doesn't resolve. A provider pin `awaiting`
 * its first writer (the owner's first pin of that provider) is null while pin.json doesn't pin that provider: the
 * owner pins them one at a time. Once pinned, its entry must resolve like any pin, and the evaluator can't drop it
 * (src/trust/pin.ts backwardMove).
 */
export function resolvePin(pin, root = ROOT) {
  const file = path.join(root, pin.file);
  if (!fs.existsSync(file)) throw new Error(`${pin.file} doesn't exist`);
  const text = fs.readFileSync(file, "utf8");
  let value;
  if (pin.json) {
    const data = JSON.parse(text);
    if (pin.awaiting && !Object.hasOwn(data.providers ?? {}, pin.json.slice("providers.".length))) return null;
    value = pin.json.split(".").reduce((at, key) => (at && typeof at === "object" ? at[key] : undefined), data);
    if (pin.prefix) value = Array.isArray(value) ? value.find((entry) => typeof entry === "string" && entry.startsWith(pin.prefix))?.slice(pin.prefix.length) : undefined;
  } else {
    value = new RegExp(pin.regex, "m").exec(text)?.[1];
  }
  if (typeof value !== "string" || !value.trim()) throw new Error(`${pin.file}: ${pin.json ?? pin.regex}${pin.prefix ? ` (${pin.prefix})` : ""} names nothing`);
  return value;
}
