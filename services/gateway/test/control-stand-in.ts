// A stand-in for the gateway's control plane as the signer and the runner reach it (run-client.ts): TLS on a Unix socket with the
// test certificate (`gateway.test`), the control bearer checked, each PUT's run token verified against the issuer's key and
// answered with the full ACK unless `reply` answers first. DELETE answers a receipt. For tests only.

import fs from "node:fs";
import type http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseJwks, verifyRunJwt, type Ed25519Authority, type RunClaims } from "../src/ed25519-jwt.ts";
import type { Pins } from "../src/run-client.ts";

export const tlsFile = (name: string): Buffer => fs.readFileSync(fileURLToPath(new URL(`./tls/${name}`, import.meta.url)));
export const CA = tlsFile("ca.pem");
export const SERVER_NAME = "gateway.test";
export const BEARER = "control-bearer-for-run-client-tests-0123";
export const PINS: Pins = { policySha256: "b".repeat(64), imageDigest: `sha256:${"c".repeat(64)}` };

export interface Put {
  raw: string;
  claims: RunClaims;
}

export interface StandIn {
  socket: string;
  puts: Put[];
  deletes: string[];
  /** What the next ACKs report; change it to model another gateway. */
  pins: Pins;
  /** Answer DELETE with this status (default 200), or drop the connection with "drop". */
  deleteAnswer: number | "drop";
  close(): Promise<void>;
}

/** Start a stand-in for `authority`'s issuer. `reply` may answer a PUT itself (return true). */
export async function controlStandIn(authority: Ed25519Authority, reply?: (put: Put, n: number, res: http.ServerResponse) => boolean | void, o: { prefix?: string; socket?: string } = {}): Promise<StandIn> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bs-ctl-"));
  const socket = o.socket ?? path.join(dir, "s");
  const keys = parseJwks(authority.jwks());
  const self: StandIn = { socket, puts: [], deletes: [], pins: { ...PINS }, deleteAnswer: 200, close: async () => undefined };
  const server = https.createServer({ key: tlsFile("server.key"), cert: tlsFile("server.pem") }, (req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${BEARER}`) {
        res.writeHead(401, { "x-blacksand-refusal": "unauthorized" }).end("{}");
        return;
      }
      if (req.method === "DELETE") {
        self.deletes.push(req.url ?? "");
        if (self.deleteAnswer === "drop") res.socket?.destroy();
        else res.writeHead(self.deleteAnswer, { "content-type": "application/json" }).end(JSON.stringify(self.deleteAnswer === 200 ? { receipt: { run: req.url } } : {}));
        return;
      }
      const body = JSON.parse(raw) as { token: string };
      const iat = (JSON.parse(Buffer.from(body.token.split(".")[1]!, "base64url").toString()) as { iat: number }).iat;
      const claims = verifyRunJwt(body.token, keys, { issuer: authority.issuer, audience: authority.audience, prefix: o.prefix ?? `${authority.issuer}-`, nowSeconds: iat });
      const put = { raw, claims };
      self.puts.push(put);
      if (reply?.(put, self.puts.length, res)) return;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runId: claims.runId, sessionId: claims.sessionId, leaseExpiresAt: new Date(claims.exp * 1000).toISOString(), ...self.pins }));
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  self.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return self;
}
