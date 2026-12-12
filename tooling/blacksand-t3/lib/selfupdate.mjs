// Fetch one exact tip, verify its first-parent history with src/trust, then
// fast-forward to that id. Both update and direct pre-build verification share
// the same versioned record and TS verifier.
import { spawnSync } from "node:child_process";
import { checkTip, verifyHead as verifyHeadTs, verifiedHere, writeVerified, RECORD } from "../../../src/trust/check.ts";
import { localGit } from "../../../src/trust/git.ts";
export { signatureKind } from "../../../src/trust/signers.ts";
import { DEADLINES, gitEnv, ownConfig, publicGit } from "./git.mjs";
import { ROOT, log } from "./util.mjs";
import { canonicalSelfOrigin, selfFetchConfig, selfFetchEnv } from "./self-fetch-auth.mjs";

/** The principals an allowed-signers file lists. */
export function principalsOf(text) {
  const principals = new Set();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const field = trimmed.startsWith('"') ? trimmed.slice(1, trimmed.indexOf('"', 1)) : trimmed.split(/\s+/)[0];
    for (const principal of field.split(",")) if (principal) principals.add(principal);
  }
  return principals;
}

const SIGNERS = ".allowed_signers";
const gitIn = (repo) => (args, opts = {}) =>
  spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 << 20, ...opts, env: { ...gitEnv({ ...process.env, ...opts.env }, "file"), GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" } });

const outOf = (git) => (args) => {
  const result = git(args);
  return result.status === 0 ? result.stdout.trim() : null;
};

const GITHUB_URL = /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/(?:[\w.-]+@)?github\.com(?::\d+)?\/|(?:[\w.-]+@)?github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

/** Canonical https://github.com/<owner>/<repo>.git for this clone's origin, else null. */
export function githubOrigin(repo) {
  let urls;
  try {
    urls = ownConfig(repo, "remote.origin.url");
  } catch {
    return null;
  }
  const name = urls.length === 1 ? GITHUB_URL.exec(urls[0])?.[1] : null;
  return name ? `https://github.com/${name}.git` : null;
}

function fetchMain(repo, remote) {
  const url = remote ?? githubOrigin(repo);
  if (!url) return { status: 1, stderr: "origin isn't a github.com repository URL, and self-update fetches only from GitHub" };
  const authenticated = remote === null && canonicalSelfOrigin(url) && ownConfig(repo, "remote.origin.url")[0] === url;
  try {
    const result = publicGit(["fetch", "--quiet", url, "main"], {
      url, repo, timeout: DEADLINES.fetch,
      ...(authenticated ? { config: selfFetchConfig(url), env: selfFetchEnv() } : {}),
    });
    if (authenticated && (result.error || result.signal || result.status !== 0)) return { status: 1, stderr: "private self-fetch failed (HTTPS/gh login, origin policy or deadline); no remote diagnostics retained" };
    return authenticated ? { status: 0, stderr: "" } : result;
  } catch (error) {
    return { status: 1, stderr: authenticated ? "private self-fetch refused by origin/transport policy" : error.message };
  }
}

/** Direct pre-build verification, including fresh clones and manual pulls. */
export function verifyHead({ repo = ROOT, now = Date.now() } = {}) {
  return verifyHeadTs({ repo, now });
}

/**
 * Fast-forwards this clone to signed new first-parent commits on main:
 * "updated", "refused", or "skipped". Call it holding the update lock.
 */
export async function selfUpdate({ repo = ROOT, remote = null, report = log, now = Date.now() } = {}) {
  const git = gitIn(repo);
  const out = outOf(git);
  const trustGit = localGit(repo);
  const head = out(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const signers = head ? out(["show", `${head}:${SIGNERS}`]) : null;
  if (!signers) return "skipped";
  if (out(["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") {
    report("self-update skipped: not on main");
    return "skipped";
  }
  if (out(["status", "--porcelain", "--untracked-files=no"])) {
    report("self-update skipped: uncommitted changes");
    return "skipped";
  }
  const fetched = fetchMain(repo, remote);
  if (fetched.error || fetched.signal || fetched.status !== 0) {
    report(`self-update skipped: couldn't fetch (${(fetched.stderr || fetched.error?.message || "timed out").trim().split("\n")[0]})`);
    return "skipped";
  }
  const tip = out(["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"]);
  if (!tip || tip === head) return "skipped";
  const firstParents = (out(["rev-list", "--first-parent", tip]) ?? "").split("\n");
  if (!firstParents.includes(head)) {
    report(`self-update refused: origin/main (${tip.slice(0, 10)}) doesn't advance main's first-parent history from this clone`);
    return "refused";
  }
  const recordedHead = verifiedHere(trustGit, RECORD, now);
  const checked = checkTip(trustGit, { tip, start: recordedHead });
  if (checked.result !== "verified") {
    report(`self-update ${checked.result}: ${checked.message}`);
    return checked.result;
  }
  const added = (out(["rev-list", "--first-parent", tip, `^${head}`]) ?? "").split("\n").filter(Boolean);
  if (out(["rev-parse", "HEAD"]) !== head) {
    report("self-update skipped: HEAD moved while the tip was checked");
    return "skipped";
  }
  if (git(["merge", "--ff-only", "--quiet", tip]).status !== 0) {
    report("self-update failed to fast-forward");
    return "skipped";
  }
  if (out(["rev-parse", "HEAD"]) !== tip) {
    report("self-update skipped: HEAD differs from the verified tip");
    return "skipped";
  }
  if (recordedHead === head) writeVerified(trustGit, RECORD, tip, now);
  report(`self-updated blacksand-t3 to ${tip.slice(0, 10)} (${added.length} signed commit(s))`);
  return "updated";
}
