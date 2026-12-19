// Security overrides (lib/overrides.json): dependency versions with advisories
// upstream hasn't fixed, replaced through pnpm's overrides. Each entry names
// the vulnerable version found (`selector`) and the fix (`version`).

import * as fs from "node:fs";

import { parseLockfile } from "./lockfile.mjs";
import { compareVersions, lineFloor as floorOf, parseVersion } from "./semver.mjs";
import { RuleDrift } from "./strip-engine.mjs";
import { entryOf, parseDocuments } from "./yaml.mjs";

const FILE = new URL("./overrides.json", import.meta.url);
const NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;
const isVersion = (v) => typeof v === "string" && !v.startsWith("v") && parseVersion(v) !== null;

const split = (pkg) => {
  const at = pkg.lastIndexOf("@");
  return { name: pkg.slice(0, at), version: pkg.slice(at + 1) };
};

/** [{ selector: "name@version", version, advisories }] from lib/overrides.json, validated. */
export const readOverrides = () => parseOverrides(fs.readFileSync(FILE, "utf8"));

/** overrides.json's text as readOverrides returns it. */
export function parseOverrides(text) {
  const { overrides } = JSON.parse(text);
  if (!Array.isArray(overrides)) throw new Error("lib/overrides.json: overrides isn't a list");
  for (const o of overrides) {
    if (typeof o?.selector !== "string" || o.selector.lastIndexOf("@") <= 0 || !NAME.test(split(o.selector).name) || !isVersion(split(o.selector).version) || !isVersion(o.version) || !Array.isArray(o.advisories)) {
      throw new Error(`lib/overrides.json: invalid entry ${JSON.stringify(o)}`);
    }
    const found = split(o.selector).version;
    if (floorOf(found) !== floorOf(o.version) || compareVersions(o.version, found) <= 0) {
      throw new Error(`lib/overrides.json: ${o.selector} -> ${o.version} must be a newer version in the same major line`);
    }
  }
  return overrides;
}

const spans = (overrides) =>
  overrides.map((o) => {
    const { name, version } = split(o.selector);
    // Automatic fixes carry an exact digest. Never extend their span below
    // the version whose incoming ranges the owner checked.
    return { name, from: o.integrity ? version : floorOf(version), to: o.version, ...(o.parents && { parents: o.parents }) };
  });

/** The overrides as pnpm-workspace.yaml `overrides:` lines. */
export const overrideYamlLines = (overrides = readOverrides()) => [
  ...new Set(spans(overrides).flatMap(s => s.parents
    ? Object.keys(s.parents).map(parent => `  "${parent}>${s.name}": ${s.to}`)
    : `  "${s.name}@>=${s.from} <${s.to}": ${s.to}`)),
].join("\n");

/** The overrides whose span holds a version `lockText` locks. */
export function neededOverrides(lockText, overrides = readOverrides()) {
  if (!overrides.length) return [];
  const locked = [...parseLockfile(lockText).packages].filter((pkg) => parseVersion(split(pkg).version));
  return overrides.filter((o) => locked.some((pkg) => overrideFor(pkg, [o])));
}

/** pnpm-workspace.yaml with `overrides` written at the top of `overrides:`. */
export function addOverrides(yaml, overrides) {
  const anchor = "\noverrides:\n";
  const found = yaml.split(anchor).length - 1;
  if (found !== 1) throw new RuleDrift(`pnpm-workspace.yaml: expected 1 match(es) of ${JSON.stringify(anchor)}, found ${found}`, { file: "pnpm-workspace.yaml", anchor });
  if (!overrides.length) return yaml;
  const patches = overrides.flatMap(o => Object.entries(o.parents ?? {}))
    .filter(([, p]) => p.patch).map(([pkg, p]) => `  "${pkg}": patches/blacksand-${p.patch}\n`).join("");
  if (patches) {
    const header = "\npatchedDependencies:\n";
    if (!yaml.includes(header)) yaml += header;
    yaml = yaml.replace(header, () => header + patches);
  }
  return yaml.replace(anchor, () => `${anchor}  # blacksand security overrides (lib/overrides.json)\n${overrideYamlLines(overrides)}\n`);
}

/** The override covering `pkg` (name@version), or null. */
export function overrideFor(pkg, overrides = readOverrides()) {
  const { name, version } = split(pkg);
  return spans(overrides).find((s) => s.name === name && (s.parents ? version === s.from : compareVersions(version, s.from) >= 0 && compareVersions(version, s.to) < 0)) ?? null;
}

/** `packages` (name@version) as a build with the overrides installs them. */
export function applyOverrides(packages, overrides = readOverrides()) {
  return [
    ...new Set(
      packages.map((pkg) => {
        const span = overrideFor(pkg, overrides);
        return span ? `${span.name}@${span.to}` : pkg;
      }),
    ),
  ];
}

function rangeEnd(op, version) {
  const { major, minor, patch } = parseVersion(version);
  const next = (n) => String(BigInt(n) + 1n);
  if (op === "~") return `${major}.${next(minor)}.0-0`;
  if (major !== "0") return `${next(major)}.0.0-0`;
  return minor !== "0" ? `0.${next(minor)}.0-0` : `0.0.${next(patch)}-0`;
}

function raisedRange(name, range, overrides) {
  const match = /^([~^]|=)?(\S+)$/.exec(range.trim());
  if (!match || !isVersion(match[2])) {
    throw new RuleDrift(`pnpm-workspace.yaml: catalog entry ${name}: ${range} can't be checked against the security override for ${name}; expected an exact version or a ^/~ range`, { file: "pnpm-workspace.yaml" });
  }
  const [, op = "", low] = match;
  const end = op === "^" || op === "~" ? rangeEnd(op, low) : null;
  const span = spans(overrides).find((s) => s.name === name && compareVersions(low, s.to) < 0 && (end ? compareVersions(end, s.from) > 0 : compareVersions(low, s.from) >= 0));
  return span ? `${op === "=" ? "" : op}${span.to}` : null;
}

/** pnpm-workspace.yaml with every catalog entry inside an override's span raised to its fix. */
export function raiseCatalog(yaml, overrides = readOverrides()) {
  overrides = overrides.filter(o => !o.parents);
  if (!overrides.length) return yaml;
  const drift = (why) => new RuleDrift(`pnpm-workspace.yaml: ${why}`, { file: "pnpm-workspace.yaml" });
  let docs;
  try {
    docs = parseDocuments(yaml);
  } catch (error) {
    throw drift(error.message);
  }
  if (docs.length !== 1 || docs[0].type !== "map") throw drift("isn't a single YAML mapping");
  const catalogs = [];
  const isEmpty = (node) => node.type === "scalar" && node.style === "empty";
  const catalog = entryOf(docs[0], "catalog");
  if (catalog && !isEmpty(catalog.value)) catalogs.push(["catalog", catalog.value]);
  const named = entryOf(docs[0], "catalogs");
  if (named && !isEmpty(named.value)) {
    if (named.value.type !== "map") throw drift("catalogs isn't a mapping");
    for (const { key, value } of named.value.entries) if (!isEmpty(value)) catalogs.push([`catalogs.${key.text}`, value]);
  }
  const overridden = new Set(spans(overrides).map((s) => s.name));
  const edits = [];
  for (const [where, node] of catalogs) {
    if (node.type !== "map") throw drift(`${where} isn't a mapping`);
    for (const { key, value } of node.entries) {
      if (value.type !== "scalar" || value.style === "empty") throw drift(`${where}.${key.text} isn't a version`);
      const alias = /^npm:((?:@[^@/\s]+\/)?[^@/\s]+)@(.+)$/.exec(value.text);
      const name = alias ? alias[1] : key.text;
      if (!overridden.has(name)) continue;
      const raised = raisedRange(name, alias ? alias[2] : value.text, overrides);
      if (raised !== null) edits.push({ value, text: alias ? `npm:${name}@${raised}` : raised, flow: Boolean(node.flow) });
    }
  }
  let out = yaml;
  for (const { value, text, flow } of edits.sort((a, b) => b.value.start - a.value.start)) {
    const quote = value.style === "single" ? "'" : value.style === "double" ? '"' : "";
    const lineEnd = out.indexOf("\n", value.end) === -1 ? out.length : out.indexOf("\n", value.end);
    const rest = out.slice(value.end, lineEnd);
    const note = !flow && /^\s*(#.*)?\r?$/.test(rest) ? ` # blacksand security override (was ${value.text})${rest.endsWith("\r") ? "\r" : ""}` : rest;
    out = `${out.slice(0, value.start)}${quote}${text}${quote}${note}${out.slice(lineEnd)}`;
  }
  return out;
}
