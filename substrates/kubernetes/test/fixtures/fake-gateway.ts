// A loopback stand-in for the gateway's control plane, on a Unix socket (the
// Mac shape: no TLS): PUT admits or renews a run (the token's Ed25519
// signature checked against the test issuer's key), DELETE closes it and
// freezes its receipt, GET pages the run's own lines. Its record lines are
// hash-chained and globally numbered, with another run's lines interleaved so
// the run's sequence has gaps. `restart()` makes the next PUT answer
// `401 run_unknown`, as a gateway that lost its live authority; a test can
// script the run's calls, tamper with answers, or refuse a PUT.

import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { parseJwks, verifyRunJwt, type RunClaims } from "../../../../services/gateway/src/ed25519-jwt.ts";
import { profileSha256 } from "../../../../services/gateway/src/qualify.ts";
import { agentNamed, launchProfile, type AgentName } from "../../src/agents.ts";
import type { GatewaySettings } from "../../src/gateway.ts";
import { sha256 } from "../../src/policy.ts";
import type { Release } from "../../src/release.ts";

export const GATEWAY_IMAGE = `registry.example.com/blacksand/gateway@sha256:${"a".repeat(64)}`;
export const POLICY_SHA256 = "b".repeat(64);
export const BEARER = "c".repeat(48);
/** A placeholder installation CA: the Unix-socket client reads none, and the sandbox gets it as a file. */
export const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIBplaceholder\n-----END CERTIFICATE-----\n";

type Line = Record<string, unknown>;

/**
 * A release that pins exactly what a spec launches: its gateway settings' image and policy, the CA in its trusted roots file,
 * its agent's images and current launch profile, and its operations as qualified for that agent. A test that changes the spec
 * afterwards gets a mismatch, as a run would.
 */
export function releaseOf(spec: { gateway: GatewaySettings; agent: AgentName; image: string; toolsImage: string | null; operations: readonly string[] }): Release {
  const client = { image: spec.image, toolsImage: spec.toolsImage, profileSha256: profileSha256(launchProfile(agentNamed(spec.agent))) };
  const operations = Object.fromEntries(spec.operations.map((op) => [op, spec.agent]));
  return { gatewayImage: spec.gateway.image, policySha256: spec.gateway.policySha256, caSha256: sha256(fs.readFileSync(spec.gateway.trustedRootsFile)), clients: { [spec.agent]: client }, operations, sha256: "e".repeat(64), commit: null };
}

export interface FakeGatewayOptions {
  /** The run's own calls, written between its admission and its close. */
  calls?: (run: { iss: string; run: string; session: string }) => Line[];
  /** Answer a PUT with this status and refusal instead (once per PUT number, 1-based). */
  refusePut?: (n: number) => { status: number; refusal: string } | null;
  /** Change a receipt page's answer before it's sent. */
  tamperPage?: (answer: { receipt: Record<string, unknown>; lines: string[]; next: number; through: number }) => void;
  /** Admission answer overrides (another policy or image, say). */
  admitted?: Partial<{ policySha256: string; imageDigest: string; sessionId: string }>;
  /** Lines per receipt page at most (the gateway's limit is the client's, up to 500). */
  pageLimit?: number;
}

export interface FakeGateway {
  settings: GatewaySettings;
  /** Every control call, in order: method, path, and the PUT body's claims (verified). */
  calls: { method: string; path: string; claims?: RunClaims; body?: Record<string, unknown> }[];
  /** The next PUT answers 401 run_unknown, as after a restart. */
  restart(): void;
  close(): Promise<void>;
}

/** A fake gateway and runner settings that reach it, with the issuer's key and bearer in runner-only files. */
export async function fakeGateway(options: FakeGatewayOptions = {}): Promise<FakeGateway> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-gw-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyFile = path.join(dir, "signing.pem");
  fs.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const bearerFile = path.join(dir, "bearer");
  fs.writeFileSync(bearerFile, `${BEARER}\n`, { mode: 0o600 });
  const caFile = path.join(dir, "ca.pem");
  fs.writeFileSync(caFile, CA_PEM);
  const socket = path.join(dir, "control.sock");
  const settings: GatewaySettings = {
    issuer: "lab",
    prefix: "lab-",
    audience: "lab.gateway",
    signingKeyFile: keyFile,
    controlBearerFile: bearerFile,
    control: `unix:${socket}`,
    trustedRootsFile: caFile,
    name: "gateway.blacksand.example",
    ports: { data: 8080, connect: 3128, control: 9443 },
    image: GATEWAY_IMAGE,
    policySha256: POLICY_SHA256,
  };
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const keys = parseJwks({ keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: `ed25519-${sha256(jwk.x).slice(0, 12)}`, x: jwk.x }] });

  const lines: string[] = [];
  let prev = "0".repeat(64);
  const write = (line: Line) => {
    const text = JSON.stringify({ v: 1, seq: lines.length + 1, t: "2026-11-01T00:00:00.000Z", prev, ...line });
    prev = sha256(`${text}\n`);
    lines.push(text);
  };
  write({ kind: "start", event: "start", volumeId: "d".repeat(64) });
  const runs = new Map<string, { session: string; keySha: string; closed: Record<string, unknown> | null }>();
  const calls: FakeGateway["calls"] = [];
  let puts = 0;
  let unknown = false;

  const answer = (res: http.ServerResponse, status: number, body: unknown, refusal?: string) => {
    res.writeHead(status, { "content-type": "application/json", ...(refusal ? { "x-blacksand-refusal": refusal } : {}) });
    res.end(JSON.stringify(body));
  };
  const runLines = (run: string) => lines.filter((l) => (JSON.parse(l) as Line).run === run);
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c: Buffer) => (data += c.toString()));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://gateway");
      calls.push({ method: req.method ?? "", path: url.pathname + url.search });
      if (req.headers.authorization !== `Bearer ${BEARER}`) return answer(res, 401, { error: "unauthorized" }, "unauthorized");
      const m = /^\/control\/v1\/runs\/([^/]+)(\/receipt)?$/.exec(url.pathname);
      if (!m) return answer(res, 404, {}, "not_found");
      const id = m[1] ?? "";
      const state = runs.get(id);
      if (req.method === "PUT" && !m[2]) {
        puts++;
        const body = JSON.parse(data) as { token: string; runKeySha256: string; deadline: number; delegations: Record<string, string> };
        let claims: RunClaims;
        try {
          claims = verifyRunJwt(body.token, keys, { issuer: "lab", audience: "lab.gateway", prefix: "lab-", nowSeconds: (JSON.parse(Buffer.from(body.token.split(".")[1] ?? "", "base64url").toString()) as { iat: number }).iat });
        } catch (error) {
          return answer(res, 401, { error: (error as Error).message }, "unauthorized");
        }
        const last = calls.at(-1);
        if (last) Object.assign(last, { claims, body });
        if (claims.runId !== id || claims.deadline !== body.deadline) return answer(res, 400, {}, "invalid_request");
        const refused = options.refusePut?.(puts);
        if (refused) return answer(res, refused.status, {}, refused.refusal);
        if (unknown) {
          unknown = false;
          return answer(res, 401, {}, "run_unknown");
        }
        if (state?.closed) return answer(res, 409, {}, "run_conflict");
        if (!state) {
          runs.set(id, { session: claims.sessionId, keySha: body.runKeySha256, closed: null });
          write({ kind: "control", event: "admit", iss: "lab", run: id, session: claims.sessionId });
          // Another run's line, so this run's sequence has a gap.
          write({ kind: "control", event: "admit", iss: "lab", run: "lab-other.0", session: "lab-sother" });
          for (const line of options.calls?.({ iss: "lab", run: id, session: claims.sessionId }) ?? []) write({ iss: "lab", run: id, session: claims.sessionId, ...line });
        } else write({ kind: "control", event: "renew", iss: "lab", run: id, session: claims.sessionId });
        return answer(res, 200, { runId: id, sessionId: claims.sessionId, leaseExpiresAt: new Date(claims.exp * 1000).toISOString(), policySha256: POLICY_SHA256, imageDigest: GATEWAY_IMAGE.split("@")[1], ...options.admitted });
      }
      if (req.method === "DELETE" && !m[2]) {
        if (!state) return answer(res, 404, {}, "run_unknown");
        if (!state.closed) {
          write({ kind: "control", event: "closing", iss: "lab", run: id, session: state.session });
          write({ kind: "control", event: "end", iss: "lab", run: id, session: state.session });
          const own = runLines(id);
          state.closed = {
            schema: "blacksand.gateway-receipt/1", issuer: "lab", run: id, session: state.session, imageDigest: GATEWAY_IMAGE.split("@")[1], policySha256: POLICY_SHA256,
            firstSeq: (JSON.parse(own[0] ?? "{}") as Line).seq, lastSeq: (JSON.parse(own.at(-1) ?? "{}") as Line).seq, rows: own.length, digest: sha256(own.map((l) => `${l}\n`).join("")), headAtEnd: prev,
          };
        }
        return answer(res, 200, { receipt: state.closed });
      }
      if (req.method === "GET" && m[2]) {
        if (!state?.closed) return answer(res, 404, {}, "not_found");
        const after = Number(url.searchParams.get("after") ?? "0");
        const limit = Math.min(Number(url.searchParams.get("limit") ?? "500"), options.pageLimit ?? 500);
        const through = state.closed.lastSeq as number;
        const page = runLines(id).filter((l) => ((JSON.parse(l) as Line).seq as number) > after).slice(0, limit);
        const next = page.length ? ((JSON.parse(page.at(-1) ?? "{}") as Line).seq as number) : through;
        const body = { receipt: { ...state.closed }, lines: page, next, through };
        options.tamperPage?.(body);
        return answer(res, 200, body);
      }
      return answer(res, 405, {}, "method_not_allowed");
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  server.unref();
  return {
    settings,
    calls,
    restart: () => void (unknown = true),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
