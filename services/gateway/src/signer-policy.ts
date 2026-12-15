// The signer's pinned policy (addendum v2 §5; fixture `signer`): who the signer is, where it listens, which gateway it admits runs
// at, and the only profiles it signs. One loader: strict JSON (`json.ts`), exactly the required fields with no default, the
// file's SHA-256 equal to BLACKSAND_POLICY_SHA256 before anything is parsed.
//
//   {"version":1,"uid":5100,"issuer":"cli","listener":"cli-gw","audience":"fixture.cli","prefix":"cli-",
//    "socket":"/run/bs/cli-signer/s","gid":5101,"controlSocket":"/run/bs/cli-control/s",
//    "gateway":"https://127.0.0.1:9443","caFile":"/etc/bs/ca.pem","gatewayServerName":"gateway.example",
//    "gatewayPolicySha256":"<64 hex>","gatewayImageDigest":"sha256:<64 hex>",
//    "keyFile":"/data/signer/key","controlFile":"/data/signer/control","tokenRoot":"/run/bs/tokens",
//    "startsPerMinute":4,"defaultProfile":"docs","profiles":{"docs":{"limits":{"runSeconds":1800},"grants":{…}}}}
//
// - `gateway` is the data base URL handed to child commands (an `https:` origin, nothing after it). The signer itself makes only
//   control calls, over TLS on `controlSocket`, verified with `caFile` for `gatewayServerName`.
// - Profiles hold the run grants (the exact shape `ed25519-jwt.ts` signs, `repos` included) and limits with a required
//   `runSeconds`; the signer signs nothing else.
//
// Where protection ends: this checks the policy's own shape and pin. Whether the gateway's ceiling admits a profile is the gateway's
// decision at PUT; whether the files it names are safe is checked by the signer when it opens them; cross-file agreement with the
// gateway policy is `validate --kind bundle`.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ID_PATTERN, checkGrants, checkLimits, type RunGrants, type RunLimits } from "./ed25519-jwt.ts";
import { parseStrictJson } from "./json.ts";
import { Fatal } from "./lifecycle.ts";
import { checkSocketPathAnywhere } from "./listen.ts";
import { isDnsName } from "./names.ts";

export interface SignerProfile {
  grants: RunGrants;
  limits: Partial<RunLimits> & { runSeconds: number };
}

export interface SignerPolicy {
  version: 1;
  uid: number;
  issuer: string;
  listener: string;
  audience: string;
  prefix: string;
  socket: string;
  gid: number;
  controlSocket: string;
  gateway: string;
  caFile: string;
  gatewayServerName: string;
  gatewayPolicySha256: string;
  gatewayImageDigest: string;
  keyFile: string;
  controlFile: string;
  tokenRoot: string;
  startsPerMinute: number;
  defaultProfile: string;
  profiles: Record<string, SignerProfile>;
}

/** The fields, every one required (fixture `signer.requiredFields`). */
export const SIGNER_FIELDS = [
  "version", "uid", "issuer", "listener", "audience", "prefix", "socket", "gid", "controlSocket", "gateway", "caFile", "gatewayServerName",
  "gatewayPolicySha256", "gatewayImageDigest", "keyFile", "controlFile", "tokenRoot", "startsPerMinute", "defaultProfile", "profiles",
] as const;
const PROFILE_FIELDS = ["grants", "limits"] as const;
export const SIGNER_POLICY_MAX_BYTES = 262_144;
const PROFILE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_PROFILES = 32;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (field: string, why: string): never => {
  throw new Fatal("invalid_config", `signer policy ${field} ${why}`);
};

function exactKeys(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
  if (!isObject(value)) return bad(at, "must be an object");
  for (const key of Object.keys(value)) if (!keys.includes(key)) bad(`${at}.${key}`, "is not a field");
  for (const key of keys) if (!Object.hasOwn(value, key)) bad(`${at}.${key}`, "is required");
  return value;
}

const absolute = (value: unknown, field: string): string =>
  typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value && !value.endsWith("/") && !value.includes("\0") ? value : bad(field, "must be an absolute, normalized path");
/** A bind or connector socket path: listen.ts's offline rules, within every supported platform's `sun_path` (round 1 A10). */
function socketPath(value: unknown, field: string): string {
  const socket = absolute(value, field);
  try {
    checkSocketPathAnywhere(socket);
  } catch (error) {
    bad(field, (error as Error).message);
  }
  return socket;
}
const numericId = (value: unknown, field: string): number => (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 2 ** 32 - 1 ? (value as number) : bad(field, "must be a numeric id"));

/** An `https:` origin with an explicit authority and nothing after it: the data base URL a child command is given. */
function origin(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^https:\/\/[^/?#@\s]+$/.test(value)) return bad(field, "must be an https origin");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return bad(field, "must be an https origin");
  }
  // No WHATWG rewrite: the text is exactly the origin the parser reads back.
  if (url.origin !== value) bad(field, "must be a canonical https origin");
  // A DNS name, or the dotted IPv4 literal a loopback data listener uses (WHATWG already refused other spellings above).
  if (!isDnsName(url.hostname) && !/^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/.test(url.hostname)) bad(field, "must name a DNS name or IPv4 literal");
  return value;
}

/** Check a parsed signer policy. Throws Fatal("invalid_config") naming the first wrong field. */
export function validateSignerPolicy(value: unknown): SignerPolicy {
  const p = exactKeys(value, SIGNER_FIELDS, "");
  if (p.version !== 1) throw new Fatal("incompatible_version", "signer policy version must be 1");
  const id = (field: string): string => (typeof p[field] === "string" && ID_PATTERN.test(p[field] as string) ? (p[field] as string) : bad(field, "must be an ID"));
  const issuer = id("issuer");
  const listener = id("listener");
  if (typeof p.audience !== "string" || !/^[\x21-\x7e]{1,120}$/.test(p.audience)) bad("audience", "must be 1-120 printable characters");
  if (typeof p.prefix !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/.test(p.prefix) || !/[-_.:]$/.test(p.prefix)) bad("prefix", "must be an ID prefix ending in a separator");
  if (!isDnsName(p.gatewayServerName)) bad("gatewayServerName", "must be a canonical DNS name");
  if (typeof p.gatewayPolicySha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.gatewayPolicySha256)) bad("gatewayPolicySha256", "must be 64 lowercase hex digits");
  if (typeof p.gatewayImageDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(p.gatewayImageDigest)) bad("gatewayImageDigest", "must be sha256:<64 lowercase hex>");
  if (!Number.isSafeInteger(p.startsPerMinute) || (p.startsPerMinute as number) < 1 || (p.startsPerMinute as number) > 600) bad("startsPerMinute", "must be an integer 1-600");
  const paths = {
    socket: socketPath(p.socket, "socket"), controlSocket: socketPath(p.controlSocket, "controlSocket"), caFile: absolute(p.caFile, "caFile"),
    keyFile: absolute(p.keyFile, "keyFile"), controlFile: absolute(p.controlFile, "controlFile"), tokenRoot: absolute(p.tokenRoot, "tokenRoot"),
  };
  if (new Set(Object.values(paths)).size !== Object.keys(paths).length) bad("paths", "must all differ");
  // The token files' directory is the signer's alone: no listener socket or private file lives in it.
  for (const [field, file] of Object.entries(paths)) if (field !== "tokenRoot" && file.startsWith(`${paths.tokenRoot}/`)) bad(field, "must not be inside tokenRoot");

  if (!isObject(p.profiles)) return bad("profiles", "must be an object");
  const names = Object.keys(p.profiles);
  if (names.length === 0 || names.length > MAX_PROFILES) bad("profiles", `must hold 1-${MAX_PROFILES} profiles`);
  const profiles: Record<string, SignerProfile> = {};
  for (const name of names) {
    if (!PROFILE_NAME.test(name)) bad(`profiles.${name}`, "is not a profile name");
    const profile = exactKeys(p.profiles[name], PROFILE_FIELDS, `profiles.${name}`);
    let grants: RunGrants;
    let limits: Partial<RunLimits>;
    try {
      grants = checkGrants(profile.grants);
    } catch {
      return bad(`profiles.${name}.grants`, "is not the run grant shape");
    }
    try {
      limits = checkLimits(profile.limits);
    } catch {
      return bad(`profiles.${name}.limits`, "holds an unknown or non-positive limit");
    }
    if (limits.runSeconds === undefined) bad(`profiles.${name}.limits.runSeconds`, "is required");
    profiles[name] = { grants, limits: limits as SignerProfile["limits"] };
  }
  if (typeof p.defaultProfile !== "string" || !Object.hasOwn(profiles, p.defaultProfile)) bad("defaultProfile", "must name a profile");

  return {
    version: 1, uid: numericId(p.uid, "uid"), issuer, listener, audience: p.audience as string, prefix: p.prefix as string, gid: numericId(p.gid, "gid"),
    gateway: origin(p.gateway, "gateway"), gatewayServerName: p.gatewayServerName as string, gatewayPolicySha256: p.gatewayPolicySha256 as string,
    gatewayImageDigest: p.gatewayImageDigest as string, startsPerMinute: p.startsPerMinute as number, defaultProfile: p.defaultProfile as string, profiles, ...paths,
  };
}

/** Load the policy file: its bytes' SHA-256 must be `expectedSha256` (else pin_mismatch), then strict JSON and the checks above. */
export function loadSignerPolicy(file: string, expectedSha256: string): { policy: SignerPolicy; sha256: string } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new Fatal("invalid_config", "the signer policy file cannot be read");
  }
  return signerPolicyFromBytes(bytes, expectedSha256);
}

export function signerPolicyFromBytes(bytes: Buffer, expectedSha256: string): { policy: SignerPolicy; sha256: string } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expectedSha256) throw new Fatal("pin_mismatch", "the signer policy is not the pinned bytes");
  let value: unknown;
  try {
    value = parseStrictJson(bytes, { maxBytes: SIGNER_POLICY_MAX_BYTES, maxDepth: 16 });
  } catch (error) {
    throw new Fatal("invalid_config", `the signer policy is not strict JSON: ${(error as Error).message}`);
  }
  return { policy: validateSignerPolicy(value), sha256 };
}
