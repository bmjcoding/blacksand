// `validate --kind gateway|egress|signer|bundle --config <absolute> --sha256 <digest>` (addendum v2 §6; fixture case
// `apps-required`): the read-only check an installer runs before it starts anything. Each kind uses that role's own loader
// (gateway policy.ts, egress egress-policy.ts, signer signer-policy.ts), so what validates is exactly what the role would load.
// No bind, no write, no private key, no network: only the named files are read.
//
// Exit 0 with `{"valid":true}` on stdout, or exit 1 with one code on stderr: `invalid_config`, `pin_mismatch` (a file's bytes are
// not the pinned digest) or `incompatible_version`.
//
// A bundle is one installation's set of policies, each pinned by digest:
//   {"version":1,
//    "gateway":{"file":"/abs/gateway.json","sha256":"<hex>"},
//    "egress":{"file":"/abs/egress.json","sha256":"<hex>"} | null,
//    "signers":{"cli":{"file":…,"sha256":…},"apps":{"file":…,"sha256":…}},
//    "appsRoutedClis":["muse-code", …]}
// and its cross-file agreement:
// - every signer names a gateway issuer with the same audience, prefix and data listener, pins the gateway policy's digest, and
//   signs only profiles inside that issuer's ceiling (grants a subset, limits no higher, runSeconds required); all signers pin one
//   gateway image, the one the gateway's `on` routes are qualified for (when any is on: the gateway refuses another at load);
// - a gateway-routed CLI in agents-apps (`appsRoutedClis` non-empty) requires the apps signer (A §5 "apps-signer is required
//   whenever any gateway-routed CLI runs in agents-apps");
// - the gateway's `standing` block pins the egress policy's digest and agrees with its suspend channel (volume, socket, timing,
//   issuer paths); a gateway with standing access needs the egress policy, and one without (`standing: null`) must not name one;
// - egress `network.excludedHosts` covers every DNS host the gateway protects (`GatewayPolicy.protectedHosts`: routes, refresh,
//   hooks, MCP, intranet, JWKS, the Git apps' API and Git origins), matched as egress matches them, so no tunnel or fetch reaches
//   one. Numeric hosts are left to egress's address rules (it dials public addresses only, outside `protectedCidrs`).
//
// The gateway's loader takes context that normally comes from its environment (S §3.1). Offline it is derived from the policy:
// the image digest every qualified route names (they must agree), the hook token variables its hooks use, and MCP bearer use. The
// installer still checks the real environment and image when the role starts.
//
// Where protection ends: this proves the files are well formed and agree with each other. It does not prove the host's users,
// groups, directories or sockets exist with the right modes (the roles check those at start) or that the signed deployment pins
// these digests.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ACCESS, type RunGrants, type RunLimits } from "./ed25519-jwt.ts";
import { excluded, loadEgressPolicy, type EgressPolicy } from "./egress-policy.ts";
import { parseStrictJson } from "./json.ts";
import { Fatal, fatalCode, type FatalCode } from "./lifecycle.ts";
import { hookTokenEnv, policyFromBytes, POLICY_MAX_BYTES, type GatewayPolicy } from "./policy.ts";
import { loadSignerPolicy, type SignerPolicy } from "./signer-policy.ts";

export const KINDS = ["gateway", "egress", "signer", "bundle"] as const;
export type Kind = (typeof KINDS)[number];

const HEX64 = /^[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const invalid = (why: string): never => {
  throw new Fatal("invalid_config", why);
};

function readPinned(file: string, sha256: string, maxBytes: number): Buffer {
  if (!path.isAbsolute(file) || path.normalize(file) !== file) return invalid(`${file} is not an absolute, normalized path`);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return invalid(`${file} cannot be read`);
  }
  if (bytes.length > maxBytes) invalid(`${file} is too large`);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Fatal("pin_mismatch", `${file} is not the pinned bytes`);
  return bytes;
}

/** The gateway policy through its own loader, with the load context derived from the policy (see the header). */
export function validateGateway(file: string, sha256: string): GatewayPolicy {
  const bytes = readPinned(file, sha256, POLICY_MAX_BYTES);
  let raw: Record<string, any>;
  try {
    raw = parseStrictJson(bytes, { maxBytes: POLICY_MAX_BYTES, maxDepth: 32 }) as Record<string, any>;
  } catch {
    return invalid("the gateway policy is not strict JSON");
  }
  if (!isObject(raw)) return invalid("the gateway policy is not an object");
  if (raw.version !== 3) throw new Fatal("incompatible_version", "the gateway policy is not version 3");
  const images = new Set<string>();
  for (const provider of Object.values(isObject(raw.providers) ? raw.providers : {})) {
    for (const route of Object.values(isObject((provider as any)?.routes) ? (provider as any).routes : {})) {
      const digest = (route as any)?.qualified?.imageDigest;
      if (typeof digest === "string") images.add(digest);
    }
  }
  if (images.size > 1) invalid("qualified routes name more than one gateway image");
  const ctx = {
    imageDigest: [...images][0] ?? `sha256:${"0".repeat(64)}`,
    hookTokenEnv: new Set(Object.keys(isObject(raw.hooks) ? raw.hooks : {}).map(hookTokenEnv)),
    mcpToken: (raw.mcp as { bearer?: unknown } | null)?.bearer === true,
  };
  try {
    return policyFromBytes(bytes, sha256, ctx, file).policy;
  } catch (error) {
    if (error instanceof Fatal) throw error;
    return invalid(`the gateway policy: ${(error as Error).message}`);
  }
}

export function validateEgress(file: string, sha256: string): EgressPolicy {
  if (!path.isAbsolute(file)) invalid(`${file} is not an absolute path`);
  return loadEgressPolicy(file, sha256).policy;
}

export function validateSigner(file: string, sha256: string): SignerPolicy {
  if (!path.isAbsolute(file)) invalid(`${file} is not an absolute path`);
  return loadSignerPolicy(file, sha256).policy;
}

/** Whether `inner` asks for nothing `outer` (an issuer's ceiling) does not give. */
export function withinCeiling(inner: { grants: RunGrants; limits: Partial<RunLimits> }, outer: { grants: RunGrants; limits: Partial<RunLimits> }): boolean {
  const g = inner.grants;
  const c = outer.grants;
  const sub = (a: readonly unknown[], b: readonly unknown[]) => a.every((x) => b.some((y) => JSON.stringify(x) === JSON.stringify(y)));
  if (!sub(g.allowedTools, c.allowedTools) || !sub(g.allowedModels, c.allowedModels) || !sub(g.billing, c.billing) || !sub(g.operations, c.operations) || !sub(g.egress, c.egress) || !sub(g.intranet, c.intranet)) return false;
  if (g.creditFallback && !c.creditFallback) return false;
  for (const [repo, access] of Object.entries(g.repos)) {
    const ceiling = c.repos[repo];
    if (ceiling === undefined || REPO_ACCESS.indexOf(access) > REPO_ACCESS.indexOf(ceiling)) return false;
  }
  for (const [name, value] of Object.entries(inner.limits) as [keyof RunLimits, number][]) {
    const max = outer.limits[name];
    if (max !== undefined && value > max) return false;
  }
  return true;
}

function pinnedRef(value: unknown, at: string): { file: string; sha256: string } {
  if (!isObject(value) || Object.keys(value).sort().join(",") !== "file,sha256" || typeof value.file !== "string" || typeof value.sha256 !== "string" || !HEX64.test(value.sha256)) return invalid(`bundle ${at} must be {file, sha256}`);
  return { file: value.file, sha256: value.sha256 };
}

const SIGNER_ROLES = ["cli", "apps"] as const;

export function validateBundle(file: string, sha256: string): void {
  const bytes = readPinned(file, sha256, 65_536);
  let b: unknown;
  try {
    b = parseStrictJson(bytes, { maxBytes: 65_536, maxDepth: 4 });
  } catch {
    return invalid("the bundle is not strict JSON");
  }
  if (!isObject(b) || Object.keys(b).sort().join(",") !== "appsRoutedClis,egress,gateway,signers,version") return invalid("the bundle is {version, gateway, egress, signers, appsRoutedClis}");
  if (b.version !== 1) throw new Fatal("incompatible_version", "the bundle is not version 1");
  const clis = b.appsRoutedClis;
  if (!Array.isArray(clis) || !clis.every((c) => typeof c === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(c)) || new Set(clis).size !== clis.length) return invalid("bundle appsRoutedClis must be distinct CLI names");
  if (!isObject(b.signers) || !Object.keys(b.signers).every((k) => (SIGNER_ROLES as readonly string[]).includes(k))) return invalid("bundle signers are keyed cli and apps");
  const signerRefs = b.signers as Record<string, unknown>;
  // A gateway-routed CLI in agents-apps without the apps signer would have nothing to sign its runs but a borrowed key.
  if (clis.length > 0 && !Object.hasOwn(signerRefs, "apps")) invalid("a gateway-routed CLI runs in agents-apps without an apps signer");

  const gwRef = pinnedRef(b.gateway, "gateway");
  const gateway = validateGateway(gwRef.file, gwRef.sha256);
  const signers = Object.entries(signerRefs).map(([role, ref]) => {
    const r = pinnedRef(ref, `signers.${role}`);
    return [role, validateSigner(r.file, r.sha256)] as const;
  });
  const issuers = new Set<string>();
  for (const [role, s] of signers) {
    const principal = gateway.principals.get(s.issuer) ?? invalid(`the ${role} signer's issuer ${s.issuer} is not a gateway principal`);
    if (issuers.has(s.issuer)) invalid(`two signers sign for ${s.issuer}`);
    issuers.add(s.issuer);
    if (principal.audience !== s.audience || principal.prefix !== s.prefix || principal.listener !== s.listener) invalid(`the ${role} signer's audience, prefix or listener is not its issuer's`);
    if (s.gatewayPolicySha256 !== gwRef.sha256) throw new Fatal("pin_mismatch", `the ${role} signer pins another gateway policy`);
    for (const [name, profile] of Object.entries(s.profiles)) {
      if (!withinCeiling(profile, principal)) invalid(`the ${role} signer's profile ${name} asks for more than ${s.issuer}'s ceiling`);
    }
  }
  // One gateway image for every signer, and the one the gateway's `on` routes are qualified for: another fails at the first ACK.
  const pinnedImages = new Set(signers.map(([, s]) => s.gatewayImageDigest));
  if (pinnedImages.size > 1) throw new Fatal("pin_mismatch", "the signers pin different gateway images");
  const required = [...gateway.routes.values()].find((rt) => rt.route === "on")?.qualified?.imageDigest;
  if (required !== undefined && pinnedImages.size === 1 && !pinnedImages.has(required)) throw new Fatal("pin_mismatch", "the signers pin another gateway image than the one its routes are qualified for");
  if (Object.hasOwn(signerRefs, "apps") && Object.hasOwn(signerRefs, "cli")) {
    const [apps, cli] = [signers.find(([r]) => r === "apps")![1], signers.find(([r]) => r === "cli")![1]];
    if (apps.uid === cli.uid || apps.keyFile === cli.keyFile || apps.controlFile === cli.controlFile) invalid("the apps signer shares an identity, key or bearer with the CLI signer");
  }

  const standing = gateway.standing;
  if (b.egress === null) {
    if (standing) invalid("the gateway pins standing egress but the bundle has no egress policy");
    return;
  }
  const egRef = pinnedRef(b.egress, "egress");
  const egress = validateEgress(egRef.file, egRef.sha256);
  if (!standing) return invalid("the bundle has an egress policy but the gateway has no standing block");
  if (standing.egressPolicySha256 !== egRef.sha256) throw new Fatal("pin_mismatch", "the gateway pins another egress policy");
  const s = egress.suspend;
  if (egress.mode !== "production" || !s) return invalid("a gateway's standing egress is a production egress policy");
  const paths = (m: Map<string, string | null>) => JSON.stringify([...m].sort(([a], [b2]) => a.localeCompare(b2)));
  if (s.volume !== standing.volume || s.socket !== standing.suspend.socket || s.heartbeatMs !== standing.heartbeatMs || s.ackMs !== standing.ackMs || s.leaseMs !== standing.leaseMs || paths(s.paths) !== paths(standing.paths)) {
    invalid("the gateway's standing block and the egress suspend channel disagree");
  }
  // Addendum §4: a gateway that offers web_fetch has the same `webFetch` block as its egress, field for field. (A production
  // egress always binds the fetch channel; a gateway may leave the tool off.)
  const fetchOf = (w: { socket: string; gid: number; urlBytes: number; responseBytes: number; perRunPerMinute: number; perIssuerPerMinute: number; inflight: number; totalMs: number } | null) =>
    w === null ? null : JSON.stringify([w.socket, w.gid, w.urlBytes, w.responseBytes, w.perRunPerMinute, w.perIssuerPerMinute, w.inflight, w.totalMs]);
  if (gateway.webFetch !== null && fetchOf(gateway.webFetch) !== fetchOf(egress.webFetch)) invalid("the gateway's and egress's webFetch blocks disagree");
  const reachable = [...gateway.protectedHosts].map((h) => h.replace(/^\[|\]$/g, "")).filter((h) => isIP(h) === 0 && !excluded(egress, h));
  if (reachable.length) invalid(`egress network.excludedHosts does not cover the gateway's protected ${reachable.sort().join(", ")}`);
}

/** Parse the fixed argv: `--kind K --config ABS --sha256 HEX`, each exactly once, nothing else. */
export function parseValidateArgs(argv: readonly string[]): { kind: Kind; config: string; sha256: string } {
  if (argv.length !== 6) return invalid("usage: validate --kind gateway|egress|signer|bundle --config <absolute> --sha256 <digest>");
  const flags = new Map<string, string>();
  for (let i = 0; i < 6; i += 2) {
    const [flag, value] = [argv[i]!, argv[i + 1]!];
    if (!["--kind", "--config", "--sha256"].includes(flag) || flags.has(flag)) invalid(`unexpected ${flag}`);
    flags.set(flag, value);
  }
  const kind = flags.get("--kind")!;
  if (!(KINDS as readonly string[]).includes(kind)) invalid("--kind is gateway, egress, signer or bundle");
  const config = flags.get("--config")!;
  if (!path.isAbsolute(config) || path.normalize(config) !== config) invalid("--config must be an absolute, normalized path");
  const sha256 = flags.get("--sha256")!;
  if (!HEX64.test(sha256)) invalid("--sha256 must be 64 lowercase hex digits");
  return { kind: kind as Kind, config, sha256 };
}

/** The whole command: what to print and the exit status. */
export function runValidate(argv: readonly string[]): { stdout: string; stderr: string; status: number; code: FatalCode | null; message: string | null } {
  try {
    const { kind, config, sha256 } = parseValidateArgs(argv);
    if (kind === "gateway") validateGateway(config, sha256);
    else if (kind === "egress") validateEgress(config, sha256);
    else if (kind === "signer") validateSigner(config, sha256);
    else validateBundle(config, sha256);
    return { stdout: `${JSON.stringify({ valid: true })}\n`, stderr: "", status: 0, code: null, message: null };
  } catch (error) {
    const code = fatalCode(error);
    return { stdout: "", stderr: `${code}\n`, status: 1, code, message: (error as Error).message };
  }
}

// The real paths, as egress.ts compares them: started through a symlink (an install's `current` link) it still runs.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // Invoked as the manifest's argv: `validate --kind …`; the leading word is the entry's name, not a flag.
  const args = process.argv.slice(2);
  const { stdout, stderr, status } = runValidate(args[0] === "validate" ? args.slice(1) : args);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = status;
}
