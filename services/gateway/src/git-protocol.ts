// Git smart HTTP, the parts the gateway checks itself (addendum v2 §4 "Git smart HTTP", G:283–342): the four routes, the
// receive-pack advertisement it rewrites, and the push prefix it reads before a push is dispatched.
// Protects: only `/git/<forge>/<owner>/<name>[.git]` plus one of the three endpoints is a route, with an exact query; a push names
// exactly one non-delete command for `refs/heads/agent/<runId>`, approved capabilities only, then `PACK` (or is the exact flush-only
// probe); a push option, certificate, atomic push, second command or other ref never reaches the forge. Pure: no sockets here.
// Where its protection ends: the pack itself is streamed unparsed (bounded by `maxPushBytes`); the forge's own branch rule on
// `main` is the hard boundary if this reader is wrong.

export type GitService = "git-upload-pack" | "git-receive-pack";

export interface GitRoute {
  /** The policy key, `<forge>/<owner>/<name>` (e.g. `gh/team/demo`). */
  repo: string;
  service: GitService;
  /** `refs` is the discovery GET; `rpc` the POST. */
  kind: "refs" | "rpc";
  permission: "read" | "write";
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SERVICES: readonly GitService[] = ["git-upload-pack", "git-receive-pack"];

/**
 * The route a raw request target names, or the refusal code: `not_found` (no such route), `lfs_unsupported` (a Git LFS path),
 * `method_not_allowed`. The raw target is matched as sent: no decoding, normalization, `..` or extra segment.
 */
export function gitRoute(method: string, rawTarget: string): GitRoute | "not_found" | "lfs_unsupported" | "method_not_allowed" {
  const q = rawTarget.indexOf("?");
  const pathname = q < 0 ? rawTarget : rawTarget.slice(0, q);
  const search = q < 0 ? "" : rawTarget.slice(q);
  const parts = pathname.split("/");
  // ["", "git", forge, owner, name(.git), ...endpoint]
  if (parts[0] !== "" || parts[1] !== "git" || parts.length < 6) return "not_found";
  const [forge, owner, rawName] = [parts[2]!, parts[3]!, parts[4]!];
  const name = rawName.endsWith(".git") ? rawName.slice(0, -4) : rawName;
  if (![forge, owner, name].every((s) => SEGMENT.test(s) && !s.endsWith(".git") && s !== "." && s !== "..")) return "not_found";
  const rest = parts.slice(5).join("/");
  if (rest === "info/lfs" || rest.startsWith("info/lfs/")) return "lfs_unsupported";
  const repo = `${forge}/${owner}/${name}`;
  if (rest === "info/refs") {
    const service = /^\?service=(git-upload-pack|git-receive-pack)$/.exec(search)?.[1] as GitService | undefined;
    if (!service) return "not_found";
    if (method !== "GET") return "method_not_allowed";
    return { repo, service, kind: "refs", permission: service === "git-upload-pack" ? "read" : "write" };
  }
  if (SERVICES.includes(rest as GitService)) {
    if (search !== "") return "not_found";
    if (method !== "POST") return "method_not_allowed";
    const service = rest as GitService;
    return { repo, service, kind: "rpc", permission: service === "git-upload-pack" ? "read" : "write" };
  }
  return "not_found";
}

/** Capabilities a push may use (report status, side band, quiet, offset deltas, agent, object format). Nothing else. */
const PUSH_CAPABILITY = /^(report-status|report-status-v2|side-band-64k|quiet|ofs-delta|agent=[\x21-\x7e]{1,100}|object-format=(sha1|sha256)|session-id=[\x21-\x7e]{1,100})$/;

/** Four hex digits of a pkt-line length; null when not one. */
function pktLength(bytes: Buffer, at: number): number | null {
  if (bytes.length < at + 4) return null;
  const hex = bytes.toString("latin1", at, at + 4);
  return /^[0-9a-f]{4}$/.test(hex) ? Number.parseInt(hex, 16) : -1;
}

/**
 * The receive-pack advertisement with every capability outside `PUSH_CAPABILITY` removed from its first ref line (so a
 * well-behaved client never offers push options, certificates or atomic pushes). Null when it is not a well-formed v0
 * advertisement; the caller refuses it as `upstream_error`.
 */
export function stripReceiveAdvertisement(body: Buffer): Buffer | null {
  const out: Buffer[] = [];
  let at = 0;
  let line = 0;
  let sawCaps = false;
  while (at < body.length) {
    const len = pktLength(body, at);
    if (len === null || len < 0 || (len > 0 && len < 4) || at + Math.max(len, 4) > body.length) return null;
    if (len === 0) {
      out.push(body.subarray(at, at + 4));
      at += 4;
      line++;
      continue;
    }
    const payload = body.subarray(at + 4, at + len);
    at += len;
    const nul = payload.indexOf(0);
    if (!sawCaps && nul >= 0) {
      sawCaps = true;
      const head = payload.subarray(0, nul);
      const capsText = payload.subarray(nul + 1).toString("latin1").replace(/\n$/, "");
      const kept = capsText.split(" ").filter((c) => c !== "" && PUSH_CAPABILITY.test(c)).join(" ");
      const rebuilt = Buffer.concat([head, Buffer.from([0]), Buffer.from(`${kept}\n`, "latin1")]);
      out.push(Buffer.from((rebuilt.length + 4).toString(16).padStart(4, "0"), "latin1"), rebuilt);
    } else out.push(Buffer.from(len.toString(16).padStart(4, "0"), "latin1"), payload);
    line++;
  }
  return line > 0 && sawCaps ? Buffer.concat(out) : null;
}

/**
 * Whether a run ID can name `refs/heads/agent/<runId>` (git-check-ref-format): no `:`, no `..`, no trailing `.` or `.lock`.
 * Policy refuses Git for an issuer whose prefix is not ref-safe; a run ID that is not is refused a push.
 */
export function refSafe(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..") && !id.endsWith(".") && !id.endsWith(".lock");
}

/** The longest push prefix the gateway reads before it decides (G:310). */
export const PUSH_PREFIX_BYTES = 64 * 1024;

export type PushDecision =
  | { kind: "more" }
  | { kind: "probe" }
  | { kind: "push"; ref: string; oldId: string; newId: string; prefixBytes: number; capabilities: string[] }
  | { kind: "refused"; code: "git_ref_denied" | "invalid_request"; why: string };

const OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Read a receive-pack request prefix (G:298–318). `bytes` is everything received so far; `ended` says the body is complete.
 * Returns `more` until the prefix is decided. The original bytes are forwarded unchanged only on `push` (or `probe`).
 */
export function readPushPrefix(bytes: Buffer, ended: boolean, runId: string): PushDecision {
  const refused = (code: "git_ref_denied" | "invalid_request", why: string): PushDecision => ({ kind: "refused", code, why });
  const short = (): PushDecision => (ended || bytes.length >= PUSH_PREFIX_BYTES ? refused("invalid_request", "the push prefix is cut or too long") : { kind: "more" });
  // The exact flush-only probe Git sends before a push over http.postBuffer.
  if (bytes.length === 4 && bytes.toString("latin1") === "0000") return ended ? { kind: "probe" } : { kind: "more" };
  let at = 0;
  let command: { ref: string; oldId: string; newId: string; capabilities: string[] } | null = null;
  for (;;) {
    const len = pktLength(bytes, at);
    if (len === null) return short();
    if (len < 0 || (len > 0 && len < 5)) return refused("invalid_request", "a pkt-line is malformed");
    if (len === 0) {
      at += 4;
      break;
    }
    if (at + len > bytes.length) return short();
    let payload = bytes.subarray(at + 4, at + len).toString("latin1");
    at += len;
    if (payload.endsWith("\n")) payload = payload.slice(0, -1);
    if (command === null && payload.startsWith("shallow ")) {
      if (!OID.test(payload.slice(8))) return refused("invalid_request", "a shallow line is malformed");
      continue;
    }
    if (command !== null) return refused("git_ref_denied", "a push may update exactly one ref");
    const nul = payload.indexOf("\0");
    if (nul < 0) return refused("invalid_request", "the command has no capability list");
    const [oldId, newId, ref, extra] = payload.slice(0, nul).split(" ");
    if (extra !== undefined || !oldId || !newId || !ref || !OID.test(oldId) || !OID.test(newId) || oldId.length !== newId.length) return refused("invalid_request", "the command is malformed");
    const capabilities = payload.slice(nul + 1).split(" ").filter((c) => c !== "");
    for (const cap of capabilities) {
      if (!PUSH_CAPABILITY.test(cap)) return refused("git_ref_denied", "the push asks for a capability that is not approved");
    }
    if (/^0+$/.test(newId)) return refused("git_ref_denied", "a push may not delete a ref");
    if (!refSafe(runId) || ref !== `refs/heads/agent/${runId}`) return refused("git_ref_denied", "a run may push only its own agent branch");
    command = { ref, oldId, newId, capabilities };
  }
  if (command === null) return refused("invalid_request", "the push names no command");
  if (bytes.length < at + 4) return short();
  if (bytes.toString("latin1", at, at + 4) !== "PACK") return refused("invalid_request", "the commands are not followed by a pack");
  return { kind: "push", ...command, prefixBytes: at };
}

/** How the forge answered a push (G "a push is a dispatch": the record says what happened to the ref, not only the HTTP status). */
export type PushResult = "ok" | "rejected" | "unknown";

/**
 * The pkt-line payloads of a whole sequence `bytes` that ends with its terminating flush (`0000`), or null when it is not one:
 * malformed, cut mid-packet, or ended on a packet boundary before the flush (round 2 F6: a cut report is not a finished one).
 */
function flushedPayloads(bytes: Buffer): Buffer[] | null {
  const out: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    const len = pktLength(bytes, at);
    if (len === null || len < 0 || (len > 0 && len < 4) || at + Math.max(len, 4) > bytes.length) return null;
    // The first flush ends the sequence: it is the whole of it only when nothing follows (round 3 A3-3: lines from two sequences
    // are never joined into one report).
    if (len === 0) return at + 4 === bytes.length ? out : null;
    if (len > 4) out.push(bytes.subarray(at + 4, at + len));
    at += len;
  }
  return null;
}

/**
 * Read a receive-pack reply's report status for `ref` (pack-protocol "report-status", with the side band demultiplexed when the
 * push asked for it): `ok` when the pack unpacked and the ref is `ok`; `rejected` when the unpack failed or the ref is `ng`;
 * `unknown` when the reply does not say (cut, malformed, or no line for the ref).
 */
export function pushReport(reply: Buffer, ref: string, sideBand: boolean): PushResult {
  // Both layers must be complete: the side band's own sequence and the report inside band 1 each end with their flush.
  let payloads = flushedPayloads(reply);
  if (!payloads) return "unknown";
  if (sideBand) {
    // Band 1 carries the report-status pkt-lines themselves; bands 2 and 3 are progress and errors.
    const band1 = Buffer.concat(payloads.filter((p) => p[0] === 1).map((p) => p.subarray(1)));
    payloads = flushedPayloads(band1);
    if (!payloads) return "unknown";
  }
  const lines = payloads.map((p) => p.toString("latin1").replace(/\n$/, ""));
  const unpack = lines.find((l) => l.startsWith("unpack "));
  if (unpack !== undefined && unpack !== "unpack ok") return "rejected";
  if (lines.some((l) => l === `ng ${ref}` || l.startsWith(`ng ${ref} `))) return "rejected";
  if (unpack === "unpack ok" && lines.includes(`ok ${ref}`)) return "ok";
  return "unknown";
}
