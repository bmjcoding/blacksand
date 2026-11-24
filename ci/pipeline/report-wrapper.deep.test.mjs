// The real report wrapper (`ci/run report`, then ci/pipeline/report.mjs), in a copy of this repository's CI and t3
// library, with only the outside stubbed: `bin/t3` (the advisory scans and upstream's releases), the issues client,
// Healthchecks.io (a local server) and, where a test says so, the messenger's webhook routine (a local HTTPS server). Otherwise the
// secret's messenger points at a closed local port, so every message built stays pending. It proves, through the
// production wiring:
//   - the watch's own scan reads the last check's resolved lockfiles, so a healthy hour is complete and pings
//     healthy, and a missing copy still fails the hourly check;
//   - a message not delivered keeps the run passing with its state (the nightly run in flight included), so the next hour,
//     which gets only a passed run's state, still knows the night is in flight;
//   - with no state (the first run, or state lost to an outage longer than records are kept), the tripwire still
//     checks from the owner's anchor, so an unmatched evaluator pin commit raises the urgent message, which,
//     pending, isn't counted as announced;
//   - a quiet hour (evaluate's exit "skip") is healthy through the real held-issue reconciler (security-issues.mjs,
//     with only GitHub's address pointed at the local server), and the last full run it carries is reconciled;
//   - with the routine: each message is posted and recorded as webhook accepted, and the bearer key is in no output or
//     log;
//   - with no messenger, even a quiet hour fails the hourly check.
// Deep: real git, signed commits, processes and a local HTTP server.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, git, key, repository, scratch, selfSigned, signersLine } from "../test/fixtures.ts";
import { envelope } from "./report.mjs";
import { ROOT } from "./upstreams.mjs";

after(cleanup);

const PIN = "tooling/blacksand-t3/pin.json";
const pin = (build) => `${JSON.stringify({ version: 1, channels: { nightly: { ref: `v0.1.9-nightly.20261110.${build}`, sha: "a".repeat(40), evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [] })}\n`;

// bin/t3, stood in for: an advisory scan is complete when it's given a resolved directory that exists.
const T3 = `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE + "/t3.log", args.join(" ") + "\\n");
const at = (name) => args[args.indexOf(name) + 1];
if (args[0] === "advisories") fs.writeFileSync(at("--out"), JSON.stringify({ channel: "nightly", release: "v0.1.9-nightly.20261110.4478", open: [], gaps: fs.existsSync(at("--resolved")) ? [] : ["no resolved lockfile"] }));
if (args[0] === "releases") fs.writeFileSync(at("--out"), JSON.stringify({ channel: "nightly", newer: ["v0.1.9-nightly.20261111.4490"] }));
`;

/** A copy of this repository's CI, with the outside stubbed, as a signed git repository; and a local Healthchecks.io. */
async function world({ realIssues = false, routine = null } = {}) {
  const dir = scratch("wrapper");
  const owner = key(dir, "owner");
  const evaluator = key(dir, "evaluator");
  const repo = repository(path.join(dir, "repo"));
  for (const sub of ["ci", "src/trust", "tooling/blacksand-t3/lib", ...(realIssues ? ["tooling/blacksand-t3/ci"] : [])]) fs.cpSync(path.join(ROOT, sub), path.join(repo.dir, sub), { recursive: true, filter: (file) => !file.includes(`${path.sep}state${path.sep}`) });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(repo.dir, "package.json"));
  fs.mkdirSync(path.join(repo.dir, "tooling/blacksand-t3/bin"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "tooling/blacksand-t3/bin/t3"), T3, { mode: 0o755 });
  if (!realIssues) {
    fs.mkdirSync(path.join(repo.dir, "tooling/blacksand-t3/ci"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, "tooling/blacksand-t3/ci/security-issues.mjs"), "");
  }
  const anchor = repo.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n${signersLine("blacksand-evaluator", evaluator)}\n`, [PIN]: pin(4478) }, owner, "the anchor");
  const seen = [];
  const seenMethods = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    req.resume();
    req.on("end", () => {
      seenMethods.push(`${req.method} ${req.url}`);
      // GitHub's issues API, stood in for: no issues open; whatever is made gets a number.
      if (req.url.startsWith("/gh/")) return void res.writeHead(200, { "content-type": "application/json" }).end(req.method === "GET" ? "[]" : JSON.stringify({ number: 7, title: "made", body: "" }));
      res.writeHead(200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // The messenger's webhook routine, stood in for: an HTTPS webhook answering `routine.status`, recording what it's sent.
  const posted = [];
  let webhook = null;
  let tlsCert = null;
  if (routine && routine !== "none") {
    const made = selfSigned(dir);
    tlsCert = made.certFile;
    webhook = https.createServer({ cert: made.cert, key: made.key }, (req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        posted.push({ url: req.url, authorization: req.headers.authorization, body });
        res.writeHead(routine.status).end("the routine's reply, never read");
      });
    });
    await new Promise((resolve) => webhook.listen(0, "127.0.0.1", resolve));
  }
  // Without the routine: a well-formed messenger at a closed port (nothing listens on port 1), so a send fails at once.
  const messenger = routine === "none" ? {} : { messenger: { kind: "grok-routine", url: webhook ? `https://127.0.0.1:${webhook.address().port}/hooks/routine` : "https://127.0.0.1:1/hooks/none", key: ROUTINE_KEY } };
  fs.writeFileSync(path.join(dir, "secret.json"), JSON.stringify({ pings: { hourly: `${base}/hourly`, nightly: `${base}/nightly` }, issuesToken: "synthetic", ...messenger }));
  const fake = path.join(dir, "fake");
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, "t3.log"), "");
  // Only GitHub's address changes, for every process the wrapper starts: the client and reconciler are the real ones.
  fs.writeFileSync(path.join(fake, "github.mjs"), `const real = globalThis.fetch;\nglobalThis.fetch = (url, init) => real(String(url).replace(/^https:\\/\\/api\\.github\\.com/, ${JSON.stringify(`${base}/gh`)}), init);\n`);
  /** One `ci/run report`, with `needs` (folder name -> files) as the launcher would hand them over. */
  const report = (needs, key = "t20261111T0113Z") =>
    new Promise((resolve) => {
      const run = path.join(dir, `run-${Math.random().toString(16).slice(2)}`);
      const out = path.join(run, "out");
      fs.mkdirSync(out, { recursive: true });
      for (const [name, files] of Object.entries(needs)) {
        for (const [file, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(run, "needs", name, file)), { recursive: true });
          fs.writeFileSync(path.join(run, "needs", name, file), text);
        }
      }
      fs.mkdirSync(path.join(run, "needs"), { recursive: true });
      const env = { PATH: process.env.PATH, HOME: run, FAKE: fake, CI_SECRET: path.join(dir, "secret.json"), CI_NEEDS: path.join(run, "needs"), CI_OUT: out, CI_KEY: key, CI_NIGHTLY_HOUR: "1", CI_TRIPWIRE_SINCE: anchor, GH_REPO: "owner/fixture", CI_CLEAN_NIGHT_LINE: "false", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...(realIssues ? { NODE_OPTIONS: `--import=${path.join(fake, "github.mjs")}` } : {}), ...(tlsCert ? { NODE_EXTRA_CA_CERTS: tlsCert } : {}) };
      const child = spawn("bash", [path.join(repo.dir, "ci", "run"), "report"], { env });
      let stderr = "";
      let stdout = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("close", (status) => resolve({ status, stderr, stdout, out, state: () => JSON.parse(fs.readFileSync(path.join(out, "state.json"), "utf8")), watch: () => JSON.parse(fs.readFileSync(path.join(out, "watch.json"), "utf8")) }));
    });
  const close = () => Promise.all([new Promise((resolve) => server.close(resolve)), ...(webhook ? [new Promise((resolve) => (webhook.closeAllConnections(), webhook.close(resolve)))] : [])]);
  return { dir, repo, owner, evaluator, anchor, seen, seenMethods, posted, fake, report, close };
}

const ROUTINE_KEY = "synthetic-bearer-key-0003";
const yesterday = JSON.stringify({ lastNightly: "2026-11-10T01:00:00.000Z", status: "checked", releases: [] });
const stateAt = (w) => JSON.stringify({ night: "2026-11-10T01:00:00.000Z", advisories: [], checkedTo: w.repo.head(), main: w.repo.head(), coverage: "complete", nightly: null });

test("the watch's scan reads the last check's resolved lockfiles: a healthy hour is complete; a missing copy still fails the hourly check", async () => {
  const w = await world();
  try {
    const healthy = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": stateAt(w) } });
    assert.equal(healthy.status, 0, healthy.stderr);
    assert.match(fs.readFileSync(path.join(w.fake, "t3.log"), "utf8"), /advisories --channel nightly --resolved \S*evaluate-check@last\/resolved --out/);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly"], "complete coverage: a healthy ping");
    w.seen.length = 0;
    const missing = await w.report({ "evaluate-check@last": { "held.json": yesterday }, report: { "state.json": stateAt(w) } });
    assert.equal(missing.status, 0, missing.stderr);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly/fail"]);
  } finally {
    await w.close();
  }
});

test("a failed send keeps the run passing with its state, so the next hour still knows the night is in flight", async () => {
  const w = await world();
  try {
    // 01:13: the nightly start has passed; this hour's evaluate will start the night. A new advisory's message isn't
    // accepted: the messenger's port is closed, so it stays pending.
    fs.writeFileSync(path.join(w.dir, "repo", "tooling/blacksand-t3/bin/t3"), T3.replace('open: []', 'open: args[0] === "advisories" && args.includes("--out") ? [{ id: "GHSA-2222-3333-4444", severity: "CRITICAL", packages: [{ pkg: "x@1.0.0", fixed: [] }] }] : []'), { mode: 0o755 });
    const first = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": stateAt(w) } }, "t20261111T0113Z");
    assert.equal(first.status, 0, `the run passes: ${first.stderr}`);
    assert.ok(w.seen.includes("/hourly/fail"), "the failure is said");
    assert.deepEqual(first.state().nightly, { due: Date.parse("2026-11-11T01:00:00Z"), startedAt: Date.parse("2026-11-11T01:13:00Z") });
    assert.deepEqual(first.state().advisories, [], "the advisory isn't marked sent");
    assert.match(fs.readFileSync(path.join(first.out, "pending.txt"), "utf8"), /^Security: 1 new high or critical advisory/);
    assert.equal(fs.readFileSync(path.join(first.out, "accepted.txt"), "utf8"), "", "nothing counted as accepted");
    assert.equal(first.watch().nightlyInFlight, false);
    // 02:13: the night's check hasn't finished; the engine hands over this passed run's state.
    const second = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": fs.readFileSync(path.join(first.out, "state.json"), "utf8") } }, "t20261111T0213Z");
    assert.equal(second.watch().nightlyInFlight, true, "still in flight: not evaluated twice");
  } finally {
    await w.close();
  }
});

test("with no state at all, the tripwire checks from the owner's anchor: an unmatched evaluator pin commit raises the urgent message", async () => {
  const w = await world();
  try {
    const leaked = w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "a pin no signer record accounts for");
    const recovered = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" } });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.match(fs.readFileSync(path.join(recovered.out, "pending.txt"), "utf8"), new RegExp(`^Urgent: 1 evaluator-signed pin commit on main that the signer's records don't account for \\(${leaked.slice(0, 10)}\\)`));
    assert.equal(fs.readFileSync(path.join(recovered.out, "accepted.txt"), "utf8"), "", "built, not sent");
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly/fail"], "said through the hourly check");
    // Pending, so not acknowledged: the checkpoint stays at the anchor, and the next hour raises it again.
    assert.equal(recovered.state().checkedTo, w.anchor);
    const again = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": fs.readFileSync(path.join(recovered.out, "state.json"), "utf8") } });
    assert.match(fs.readFileSync(path.join(again.out, "pending.txt"), "utf8"), new RegExp(leaked.slice(0, 10)));
    // The first run ever, with the anchor at the head: nothing to check, nothing sent.
    const fresh = await world();
    try {
      const first = await fresh.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" } });
      assert.equal(fs.readFileSync(path.join(first.out, "accepted.txt"), "utf8"), "");
      assert.equal(fs.readFileSync(path.join(first.out, "pending.txt"), "utf8"), "");
    } finally {
      await fresh.close();
    }
  } finally {
    await w.close();
  }
  assert.ok(git(ROOT, ["rev-parse", "HEAD"]).length === 40);
  assert.equal(spawnSync("true").status, 0);
});

test("a quiet hour is a healthy hour through the real held-issue reconciler, and the last full run it carries is still reconciled", async () => {
  const w = await world({ realIssues: true });
  try {
    const check = { "held.json": yesterday, "resolved/base.yaml": "lockfile" };
    // A quiet hour's evaluate, before any full run: exit "skip", nothing else.
    const quiet = await w.report({ "evaluate@last": { exit: "skip\n" }, "evaluate-check@last": check, report: { "state.json": stateAt(w) } });
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /evaluate job failed/);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly"], `a healthy ping: ${quiet.stderr}`);
    assert.ok(w.seenMethods.includes("GET /gh/repos/owner/fixture/issues?state=open&per_page=100&page=1"), "the real client asked the stand-in");
    // One advisory check, over the check's resolved copy; nothing reads the quiet evaluate's (absent) resolved.
    const scans = fs.readFileSync(path.join(w.fake, "t3.log"), "utf8").split("\n").filter((line) => line.startsWith("advisories"));
    assert.deepEqual(scans.map((line) => /--resolved (\S+)/.exec(line)[1].endsWith("evaluate-check@last/resolved")), [true]);
    // A quiet hour carrying a held full run (as ci/run evaluate leaves it): the held issue is made from that run.
    w.seen.length = 0;
    w.seenMethods.length = 0;
    const carried = await w.report({ "evaluate@last": { exit: "skip\n", "ran-exit": "3\n", "report.md": "every candidate held\n" }, "evaluate-check@last": check, report: { "state.json": stateAt(w) } });
    assert.equal(carried.status, 0, carried.stderr);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly"], carried.stderr);
    assert.ok(w.seenMethods.includes("POST /gh/repos/owner/fixture/issues"), "the held issue is made from the carried run");
    // A genuine failure is still one.
    w.seen.length = 0;
    const failed = await w.report({ "evaluate@last": { exit: "1\n" }, "evaluate-check@last": check, report: { "state.json": stateAt(w) } });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stderr, /the evaluate job failed \(exit `?1`?\)/);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly/fail"]);
  } finally {
    await w.close();
  }
});

test("a provider-only night is never 'all current': its checked pin is ready for a signature, and once published it's released", async () => {
  const w = await world();
  try {
    const withCodex = (version) => `${JSON.stringify({ ...JSON.parse(pin(4478)), providers: { "@openai/codex": version } })}\n`;
    const before = w.repo.commit({ [PIN]: withCodex("0.50.0") }, w.owner, "the owner pins Codex");
    // The night's check: the channel exactly as main has it, Codex moved; publication is off, so it waits.
    const tonight = JSON.stringify({ lastNightly: "2026-11-11T01:00:00.000Z", status: "checked", releases: [] });
    const state = JSON.stringify({ night: "2026-11-10T01:00:00.000Z", nightStatus: "checked", advisories: [], checkedTo: before, main: before, coverage: "complete", nightly: null });
    const waiting = await w.report({ "evaluate-check@last": { "held.json": tonight, "resolved/base.yaml": "lockfile", "ready/pin.json": withCodex("0.51.0") }, report: { "state.json": state } });
    assert.equal(waiting.status, 0, waiting.stderr);
    const said = fs.readFileSync(path.join(waiting.out, "pending.txt"), "utf8");
    assert.match(said, /^Ready for your signature: provider CLI @openai\/codex@0\.51\.0\.$/m);
    assert.doesNotMatch(said, /All current/);
    // The owner signs it: main pins 0.51.0. The next night's digest says it's released, and no longer ready.
    w.repo.commit({ [PIN]: withCodex("0.51.0") }, w.owner, "Pin provider CLIs: @openai/codex@0.51.0");
    const next = JSON.stringify({ lastNightly: "2026-11-12T01:00:00.000Z", status: "checked", releases: [] });
    const published = await w.report({ "evaluate-check@last": { "held.json": next, "resolved/base.yaml": "lockfile", "ready/pin.json": withCodex("0.51.0") }, report: { "state.json": state } }, "t20261112T0113Z");
    assert.equal(published.status, 0, published.stderr);
    const released = fs.readFileSync(path.join(published.out, "pending.txt"), "utf8");
    assert.match(released, /^Released: provider CLI @openai\/codex@0\.51\.0 \(was 0\.50\.0\)\.$/m);
    assert.doesNotMatch(released, /Ready for your signature|All current/);
  } finally {
    await w.close();
  }
});

test("a provider the check would move but the evaluation didn't is a fix in the message, not 'all current', until a checked pin carries it", async () => {
  const w = await world();
  try {
    const withCodex = (version) => `${JSON.stringify({ ...JSON.parse(pin(4478)), providers: { "@openai/codex": version } })}\n`;
    const before = w.repo.commit({ [PIN]: withCodex("1.0.0") }, w.owner, "the owner pins Codex");
    // The check's own derivation: 1.0.1 passes; the evaluation (its registry read failed) left the pin as main has it.
    const held = JSON.stringify({ lastNightly: "2026-11-11T01:00:00.000Z", status: "checked", releases: [], providers: [{ name: "@openai/codex", pinned: "1.0.0", eligible: "1.0.1", approval: [], time: [], fix: [] }] });
    const state = JSON.stringify({ night: "2026-11-10T01:00:00.000Z", nightStatus: "checked", advisories: [], checkedTo: before, main: before, coverage: "complete", nightly: null });
    const missed = await w.report({ "evaluate-check@last": { "held.json": held, "resolved/base.yaml": "lockfile" }, report: { "state.json": state } });
    assert.equal(missed.status, 0, missed.stderr);
    const said = fs.readFileSync(path.join(missed.out, "pending.txt"), "utf8");
    assert.match(said, /^Needs a fix: provider CLI @openai\/codex has a version that passed every check here but wasn't pinned \(the evaluation\)\.$/m);
    assert.doesNotMatch(said, /All current/);
    // A checked pin carrying it: ready for a signature, and no fix.
    const ready = await w.report({ "evaluate-check@last": { "held.json": held, "resolved/base.yaml": "lockfile", "ready/pin.json": withCodex("1.0.1") }, report: { "state.json": state } });
    const readyText = fs.readFileSync(path.join(ready.out, "pending.txt"), "utf8");
    assert.match(readyText, /^Ready for your signature: provider CLI @openai\/codex@1\.0\.1\.$/m);
    assert.doesNotMatch(readyText, /Needs a fix|All current/);
  } finally {
    await w.close();
  }
});

test("with the routine, each message is posted and recorded as webhook accepted, and the key is in no output or log", async () => {
  const w = await world({ routine: { status: 200 } });
  try {
    const leaked = w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "a pin no signer record accounts for");
    const first = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": stateAt(w).replace(w.repo.head(), w.anchor) } });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(w.posted.length, 1, "one message, one request");
    assert.equal(w.posted[0].authorization, `Bearer ${ROUTINE_KEY}`);
    const sent = JSON.parse(w.posted[0].body);
    assert.equal(sent.kind, "tripwire");
    assert.match(sent.message, new RegExp(`^Urgent: 1 evaluator-signed pin commit on main .*\\(${leaked.slice(0, 10)}\\)`));
    assert.match(fs.readFileSync(path.join(first.out, "accepted.txt"), "utf8"), /^Urgent: /);
    assert.equal(fs.readFileSync(path.join(first.out, "pending.txt"), "utf8"), "");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first.out, "messages.json"), "utf8")).map((r) => [r.envelope.id, r.result]), [[sent.id, "webhook accepted"]]);
    assert.equal(first.state().checkedTo, leaked, "accepted, so the tripwire moves on");
    assert.deepEqual(first.state().pending, []);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly"]);
    assert.match(first.stdout, /1 message\(s\) webhook accepted \(Bot completion and phone delivery unconfirmed\)/);
    const everything = () => [first.stdout, first.stderr, ...fs.readdirSync(first.out).filter((n) => fs.statSync(path.join(first.out, n)).isFile()).map((n) => fs.readFileSync(path.join(first.out, n), "utf8"))].join("\n");
    assert.ok(!everything().includes(ROUTINE_KEY), "the key is in no output or log");
    assert.ok(!everything().includes("/hooks/routine") && !everything().includes("never read"), "nor the routine's URL or reply");
  } finally {
    await w.close();
  }
});

test("a routine that doesn't answer 200 leaves the message pending, fails the hourly check, and keeps the state where it was", async () => {
  const w = await world({ routine: { status: 503 } });
  try {
    w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "a pin no signer record accounts for");
    const run = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": stateAt(w).replace(w.repo.head(), w.anchor) } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(w.posted.length, 1, "one attempt");
    assert.match(fs.readFileSync(path.join(run.out, "pending.txt"), "utf8"), /^Urgent: /);
    assert.equal(fs.readFileSync(path.join(run.out, "accepted.txt"), "utf8"), "");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run.out, "messages.json"), "utf8")).map((r) => r.result), ["status 503"]);
    assert.equal(run.state().checkedTo, w.anchor, "not accepted: the tripwire raises it again next hour");
    assert.equal(run.state().pending.length, 1);
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly/fail"]);
    assert.match(run.stdout, /1 pending, sent again next hour: status 503/);
  } finally {
    await w.close();
  }
});

test("with no messenger in the secret, even a quiet hour fails the hourly check", async () => {
  const w = await world({ routine: "none" });
  try {
    const quiet = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": stateAt(w) } });
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(fs.readFileSync(path.join(quiet.out, "pending.txt"), "utf8"), "", "nothing to send");
    assert.deepEqual(w.seen.filter((url) => url.startsWith("/hourly")), ["/hourly/fail"]);
    assert.match(quiet.stderr, /the secret's messenger is missing: every message stays pending, and the hourly check fails/);
  } finally {
    await w.close();
  }
});

test("the run's summary counts what the webhook accepted and what's still pending, retried envelopes included", async () => {
  const w = await world({ routine: { status: 200 } });
  try {
    // Six envelopes pending from earlier hours, and a quiet hour now.
    const pending = Array.from({ length: 6 }, (_, i) => ({ subject: `CVE-2026-${10000 + i}`, envelope: envelope({ kind: "advisories", time: `2026-11-11T0${i}:13:00.000Z`, message: `Security: advisory ${i}.` }) }));
    const state = JSON.stringify({ ...JSON.parse(stateAt(w)), nightStatus: "checked", pending });
    const run = await w.report({ "evaluate-check@last": { "held.json": yesterday, "resolved/base.yaml": "lockfile" }, report: { "state.json": state } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(w.posted.length, 4);
    assert.match(run.stdout, /^4 message\(s\) webhook accepted \(Bot completion and phone delivery unconfirmed\); 2 pending, sent again next hour: waiting its turn$/m);
    assert.equal(run.state().pending.length, 2);
  } finally {
    await w.close();
  }
});
