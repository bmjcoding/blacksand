// The gateway's environment (spec §3.1): exactly these application inputs and nothing else. Every address, port and range is in
// the signed policy; the environment names the policy, its pinned digest, the state directory, the image identity, the TLS pair
// and the bearer secrets the policy refers to. No defaults, no Region, no local time zone, no fallback configuration: a missing or
// malformed input exits before anything listens. An unknown BLACKSAND_ variable is refused too, so a typo is never silently ignored.
import { X509Certificate, createPrivateKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GatewayConfig {
  policyFile: string;
  policySha256: string;
  stateDir: string;
  imageDigest: string;
  tls: { cert: Buffer; key: Buffer } | null;
  mcpToken: string | null;
  /** Hook bearers by environment variable name (`BLACKSAND_HOOK_<ID>_TOKEN`). */
  hookTokens: Map<string, string>;
}

export class ConfigError extends Error {}

const KNOWN = new Set([
  "BLACKSAND_POLICY_FILE", "BLACKSAND_POLICY_SHA256", "BLACKSAND_STATE_DIR", "BLACKSAND_IMAGE_DIGEST", "BLACKSAND_TLS_CERT_FILE",
  "BLACKSAND_TLS_KEY_FILE", "BLACKSAND_UPSTREAM_MCP_TOKEN",
]);
const HOOK_TOKEN = /^BLACKSAND_HOOK_[A-Z0-9_]+_TOKEN$/;
const SECRET = /^[\x21-\x7e]{16,16384}$/;

const absolute = (name: string, value: string | undefined): string => {
  if (!value || !path.isAbsolute(value) || path.normalize(value) !== value) throw new ConfigError(`${name} must be an absolute, normalized path`);
  return value;
};

/** Whether `dir` lies inside the system temporary directory, where state would not outlive the host. */
function underTemp(dir: string): boolean {
  const temps = [os.tmpdir(), "/tmp", "/var/tmp", "/private/tmp"].map((t) => {
    try {
      return fs.realpathSync(t);
    } catch {
      return t;
    }
  });
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {
    // Checked by openState; the literal path is compared here.
  }
  return temps.some((t) => real === t || real.startsWith(`${t}${path.sep}`));
}

/** Read and check the environment. `needTls` is whether any policy listener uses TLS. Throws ConfigError. */
export function readConfig(env: NodeJS.ProcessEnv, needTls: boolean, options: { allowTempState?: boolean } = {}): GatewayConfig {
  for (const name of Object.keys(env)) if (name.startsWith("BLACKSAND_") && !KNOWN.has(name) && !HOOK_TOKEN.test(name)) throw new ConfigError(`${name} is not a gateway input`);
  const policyFile = absolute("BLACKSAND_POLICY_FILE", env.BLACKSAND_POLICY_FILE);
  const policySha256 = env.BLACKSAND_POLICY_SHA256 ?? "";
  if (!/^[0-9a-f]{64}$/.test(policySha256)) throw new ConfigError("BLACKSAND_POLICY_SHA256 must be 64 lowercase hex digits");
  const stateDir = absolute("BLACKSAND_STATE_DIR", env.BLACKSAND_STATE_DIR);
  // Tests run on temporary directories by passing allowTempState; the service itself never does.
  if (!options.allowTempState && underTemp(stateDir)) throw new ConfigError("BLACKSAND_STATE_DIR must be a persistent directory outside the temporary folder");
  const imageDigest = env.BLACKSAND_IMAGE_DIGEST ?? "";
  if (!/^sha256:[0-9a-f]{64}$/.test(imageDigest)) throw new ConfigError("BLACKSAND_IMAGE_DIGEST must be sha256:<64 hex>");

  let tls: GatewayConfig["tls"] = null;
  const certFile = env.BLACKSAND_TLS_CERT_FILE;
  const keyFile = env.BLACKSAND_TLS_KEY_FILE;
  if ((certFile === undefined) !== (keyFile === undefined)) throw new ConfigError("BLACKSAND_TLS_CERT_FILE and BLACKSAND_TLS_KEY_FILE come as a pair");
  if (needTls && certFile === undefined) throw new ConfigError("a TLS listener needs BLACKSAND_TLS_CERT_FILE and BLACKSAND_TLS_KEY_FILE");
  if (certFile !== undefined && keyFile !== undefined) {
    const cert = fs.readFileSync(absolute("BLACKSAND_TLS_CERT_FILE", certFile));
    const key = fs.readFileSync(absolute("BLACKSAND_TLS_KEY_FILE", keyFile));
    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(cert);
      if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error("mismatch");
    } catch {
      throw new ConfigError("the TLS key does not match its certificate");
    }
    const now = Date.now();
    if (Date.parse(x509.validFrom) > now || Date.parse(x509.validTo) <= now) throw new ConfigError("the TLS certificate is not currently valid");
    tls = { cert, key };
  }

  const mcpToken = env.BLACKSAND_UPSTREAM_MCP_TOKEN ?? null;
  if (mcpToken !== null && !SECRET.test(mcpToken)) throw new ConfigError("BLACKSAND_UPSTREAM_MCP_TOKEN must be 16–16384 printable characters");
  const hookTokens = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (!HOOK_TOKEN.test(name) || value === undefined) continue;
    if (!SECRET.test(value)) throw new ConfigError(`${name} must be 16–16384 printable characters`);
    hookTokens.set(name, value);
  }
  return { policyFile, policySha256, stateDir, imageDigest, tls, mcpToken, hookTokens };
}
