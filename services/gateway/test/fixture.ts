// What the gateway's own tests share: the shipped example policy made loadable with a test signer's keys, a fresh state directory,
// and the run registry over real records and journal files. Nothing here listens on a socket.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { realFs, type FsOps } from "../src/atomic.ts";
import { realSystem, type BindSystem } from "../src/listen.ts";
import { createEd25519Authority, newRunId, newRunKey, runKeySha256, type Ed25519Authority, type RunGrants } from "../src/ed25519-jwt.ts";
import type { Journal } from "../src/journal.ts";
import { validatePolicy, type GatewayPolicy, type LoadContext } from "../src/policy.ts";
import type { Records } from "../src/records.ts";
import { RunRegistry, type RunsOptions } from "../src/runs.ts";
import { initState, openState } from "../src/state.ts";
import { TokenVerifier } from "../src/tokens.ts";

export const EXAMPLE_POLICY = fileURLToPath(new URL("../policy.example.json", import.meta.url));
export const IMAGE = `sha256:${"a".repeat(64)}`;
export const POLICY_SHA = "f".repeat(64);
export const LOAD: LoadContext = { imageDigest: IMAGE, hookTokenEnv: new Set(["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN"]), mcpToken: true };

/**
 * node:fs with an fsync that only checks the descriptor is open. On macOS each real fsync is a full drive-cache flush
 * (F_FULLFSYNC), and parallel test files queue on the drive for them: about two thirds of the fast tier's time. Socket,
 * registry and fault-injection tests build on this. Which calls storage makes, and in what order, is proven with injected
 * FsOps (atomic, journal, records-faults, egress-log tests); atomic, state and records tests keep node:fs's real fsync, and
 * load.deep.test.ts syncs to the disk under load.
 */
export const unflushedFs: FsOps = { ...realFs, fsync: (fd) => void fs.fstatSync(fd) };

/**
 * realSystem with an ACL check that skips spawning `/bin/ls -lde` on every socket bind in tests. Real ACL detection
 * (including a real macOS ACL via `/bin/chmod +a`) stays covered in listen.test.ts and in the spawned role-process tests.
 */
export const noAclSystem: BindSystem = { ...realSystem, acl: () => false };

export type RawPolicy = Record<string, any>;
export const examplePolicy = (): RawPolicy => JSON.parse(fs.readFileSync(EXAMPLE_POLICY, "utf8"));

/** The example with static keys from `signers` (by issuer) in place of the JWKS URL, plus whatever `mutate` changes. */
export function testPolicy(signers: Record<string, Ed25519Authority>, mutate: (p: RawPolicy) => void = () => {}, ctx: LoadContext = LOAD): GatewayPolicy {
  const p = examplePolicy();
  p.network.destinations = p.network.destinations.filter((d: { host: string }) => d.host !== "issuer.example");
  const lab = p.principals.lab;
  delete lab.jwksUrl;
  p.principals = {};
  for (const [iss, signer] of Object.entries(signers)) p.principals[iss] = { ...structuredClone(lab), prefix: `${iss}-`, audience: signer.audience, jwks: signer.jwks(), controlSha256: (iss === "lab" ? "6" : "7").repeat(64) };
  if (Object.keys(signers).length !== 1 || !signers.lab) {
    p.qualifyIssuer = null;
    p.providers.anthropic.routes.messages.route = "off";
    delete p.providers.anthropic.routes.messages.fixtures; // production refuses fixtures
  }
  mutate(p);
  return validatePolicy(p, ctx);
}

export const signer = (iss: string): Ed25519Authority => createEd25519Authority({ issuer: iss, audience: `${iss}.gateway` });

export function stateDir(): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-state-")), "state");
  initState(dir, { fs: unflushedFs });
  return dir;
}

export interface Opened {
  runs: RunRegistry;
  records: Records;
  journal: Journal;
  close(): void;
}

/** Open a state directory under `policy` and rebuild runs from its records, as the server does at start. */
export async function openRegistry(dir: string, policy: GatewayPolicy, now: () => number, extra: Partial<RunsOptions> = {}): Promise<Opened> {
  const { records, journal, volumeId } = openState(dir, { ...policy.records, now, fs: unflushedFs });
  records.append({ kind: "start", event: "start", volume: volumeId, image: IMAGE, policy: POLICY_SHA, torn: records.torn ?? null });
  const verifier = new TokenVerifier(policy.principals, { now, fetch: async () => Buffer.alloc(0) });
  const usableOperation = (iss: string, op: string): boolean => {
    const r = policy.routes.get(op);
    return r !== undefined && (r.route === "on" || (r.route === "qualify" && policy.qualifyIssuer === iss));
  };
  const runs = new RunRegistry({ policy, policySha256: POLICY_SHA, imageDigest: IMAGE, records, journal, verifier, now, usableOperation, ...extra });
  runs.rebuild();
  await runs.finishInterrupted();
  return { runs, records, journal, close: () => (runs.stop(), records.close()) };
}

export const GRANTS: RunGrants = { allowedTools: ["read_document"], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} };

/** A run ready to PUT: its ID, session, key and a signed token. */
export function runFor(auth: Ed25519Authority, nowSeconds: number, o: { deadline?: number; session?: string; grants?: RunGrants; random?: string } = {}) {
  const deadline = o.deadline ?? nowSeconds + 3600;
  const runId = o.random ? `${auth.issuer}-${deadline}.${o.random}` : newRunId(`${auth.issuer}-`, deadline);
  const sessionId = o.session ?? `${auth.issuer}-s1`;
  const runKey = newRunKey();
  const token = (over: { nowSeconds?: number; grants?: RunGrants } = {}): string =>
    auth.sign({ runId, sessionId, deadline, subject: "agent", grants: over.grants ?? o.grants ?? GRANTS, nowSeconds: over.nowSeconds ?? nowSeconds });
  return { runId, sessionId, deadline, runKey, token, body: (t = token()) => ({ token: t, runKeySha256: runKeySha256(runKey), deadline, delegations: {} }) };
}
