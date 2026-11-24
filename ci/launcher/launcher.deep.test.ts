// Passes of the launcher (launcher.ts) against real mirrors and ssh-keygen,
// with the bucket and the guests faked: which site runs a job (a fresh
// heartbeat holds the cloud off the Mac site's platforms; a stale or missing one
// doesn't; the Mac site writes none while it can't start a guest), two sites running
// one job (two records, nothing else), a launcher killed mid-job (the job is due
// again), secrets (only the verified default tip's), records (signed, and a
// changed one doesn't verify), the signer's proposal, and reaping guests past
// their deadline at both sites. Deep: signed histories and real signatures.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, git, key, repository, scratch, signersLine, ustar, type Key } from "../test/fixtures.ts";
import type { Bucket } from "./bucket.ts";
import { parseConfig, type Config } from "./config.ts";
import { ec2Guests } from "./ec2.ts";
import { exec, type Exec } from "./exec.ts";
import type { GuestRun, Guests } from "./guests.ts";
import { launcher } from "./launcher.ts";
import { readTar, verifyRecord } from "./record.ts";
import type { Platform } from "./table.ts";
import { imageDigest, tartGuests } from "./tart.ts";

after(cleanup);

const NOW = Date.parse("2026-11-10T22:30:00Z");
const SYNTHETIC = `sha256:${"0".repeat(64)}`;
const ALL = ["linux-x64", "linux-arm64", "macos-arm64"];

/** A Tart home with one base image, `name`, whose disk holds `bytes`: the folder, and the image's digest. */
async function tartHome(name: string, bytes: string) {
  const home = scratch("tart-home");
  const vm = path.join(home, "vms", name);
  fs.mkdirSync(vm, { recursive: true });
  fs.writeFileSync(path.join(vm, "config.json"), "{}\n");
  fs.writeFileSync(path.join(vm, "disk.img"), bytes);
  fs.writeFileSync(path.join(vm, "nvram.bin"), "nvram");
  return { home, digest: await imageDigest(vm) };
}
const tartConfig = (digest: string, minFreeGiB = 1) => ({ images: { "linux-arm64": { name: "base-linux", digest } }, slots: [{ cpu: 2, memoryMiB: 4096, sizes: ["small" as const] }], minFreeGiB, heartbeatMinutes: 5 });
const ec2Config = { templates: {}, maxGuests: 1, guestRoleId: "AROAFIXTUREFIXTURE", group: "g", vouchedBy: "mac", vouchedPlatforms: [], staleMinutes: 30, idleMinutes: 10, maxHours: 1 };

/** A bucket in memory; `modified` is when each key was last written, by the fake clock. */
function memoryBucket(clock: { now: number }) {
  const objects = new Map<string, { data: Buffer; modified: number }>();
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const bucket: Bucket = {
    read: async (k) => (objects.has(k) ? { text: objects.get(k)!.data.toString(), modified: objects.get(k)!.modified } : null),
    write: async (k, text) => void objects.set(k, { data: Buffer.from(text), modified: clock.now }),
    upload: async (file, k) => void objects.set(k, { data: fs.readFileSync(file), modified: clock.now }),
    download: async (k, file) => (objects.has(k) ? (fs.writeFileSync(file, objects.get(k)!.data), true) : false),
    list: async (prefix, limit) => [...objects.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit),
    remove: async (k) => void objects.delete(k),
    sync: async (dir, prefix, direction) => {
      if (direction === "up") for (const file of walk(dir)) objects.set(prefix + path.relative(dir, file), { data: fs.readFileSync(file), modified: clock.now });
      else for (const [k, v] of objects) if (k.startsWith(prefix)) fs.mkdirSync(path.dirname(path.join(dir, k.slice(prefix.length))), { recursive: true }), fs.writeFileSync(path.join(dir, k.slice(prefix.length)), v.data);
    },
    size: async (k) => objects.get(k)?.data.length ?? null,
  };
  return { bucket, objects };
}

/** Guests that read their input and return an archive at once (or never, with `hang`). */
function fakeGuests({ can = true, hang = false, outputs = (_: GuestRun, job: Record<string, unknown>): Record<string, string> => ({ [`outputs/${String(job.job)}`]: "" }) } = {}) {
  const ran: { job: Record<string, unknown>; secret: string | null; needs: string[] }[] = [];
  const guests: Guests = {
    claim: () => ({ slot: 0, release() {} }),
    async run(run) {
      const job = JSON.parse(fs.readFileSync(path.join(run.input, "job.json"), "utf8")) as Record<string, unknown>;
      const secret = fs.existsSync(path.join(run.input, "secret")) ? fs.readFileSync(path.join(run.input, "secret"), "utf8") : null;
      ran.push({ job, secret, needs: fs.readdirSync(path.join(run.input, "needs")) });
      if (hang) await new Promise(() => {});
      return { archive: ustar({ "result.json": '{"exit":0}', log: `ran ${String(job.job)}\n`, "outputs/": "", ...outputs(run, job) }), timedOut: false, image: "fixture-image" };
    },
    reap: async () => {},
    canStart: async () => (can ? (["linux-arm64", "macos-arm64"] as Platform[]) : []),
  };
  return { guests, ran };
}

const JOBS = {
  version: 1,
  jobs: {
    checks: { trigger: { push: { refs: ["refs/heads/main", "refs/heads/topic"] } }, platform: "linux-x64", size: "small", minutes: 10 },
    mac: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "macos-arm64", size: "small", minutes: 10 },
    alerts: { trigger: { push: { refs: ["refs/heads/main", "refs/heads/topic"] } }, platform: "linux-x64", size: "small", minutes: 10, secret: "issues-token" },
  },
};

function world(jobs: unknown = JOBS) {
  const dir = scratch("launcher");
  const owner = key(dir, "owner");
  const origin = repository(path.join(dir, "origin"));
  origin.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n`, "ci/jobs.json": `${JSON.stringify(jobs)}\n` }, owner, "first");
  fs.writeFileSync(path.join(dir, "issues-token"), "synthetic-token\n");
  const clock = { now: NOW };
  const { bucket, objects } = memoryBucket(clock);
  return { dir, owner, origin, clock, bucket, objects };
}

function site(w: ReturnType<typeof world>, name: string, kind: "tart" | "ec2", signer = false, keepDays = 14, vouchedPlatforms = ALL, templates: unknown = { "linux-x64": { small: ["guest-x64-small"] }, "linux-arm64": { small: ["guest-arm64-small"] } }): { config: Config; recordKey: Key } {
  const recordKey = key(w.dir, `record-${name}`);
  const config = parseConfig(
    JSON.stringify({
      version: 1,
      site: name,
      region: "zz-test-1",
      bucket: "example-ci-bucket",
      stateDir: path.join(w.dir, `state-${name}`),
      pollSeconds: 60,
      outputMiB: 16,
      keepDays,
      recordKey: { file: recordKey.private },
      secrets: { "issues-token": { file: path.join(w.dir, "issues-token") } },
      repositories: [{ name: "fixture", url: `file://${w.origin.dir}`, defaultBranch: "main", refs: ["refs/heads/*"], fetchKey: null, knownHosts: null, signers: signersLine("blacksand-owner", w.owner), maxMinutes: 60, vars: { GH_REPO: "owner/fixture" } }],
      tart: kind === "tart" ? { images: { "linux-arm64": { name: "base-linux", digest: SYNTHETIC }, "macos-arm64": { name: "base-macos", digest: SYNTHETIC } }, slots: [{ cpu: 4, memoryMiB: 8192, sizes: ["large", "small"] }], minFreeGiB: 1, heartbeatMinutes: 5 } : null,
      ec2: kind === "ec2" ? { templates, maxGuests: 2, guestRoleId: "AROAFIXTUREFIXTURE", group: "launcher-group", vouchedBy: "mac", vouchedPlatforms, staleMinutes: 30, idleMinutes: 10, maxHours: 12 } : null,
      signer: signer ? { group: "signer-group", repository: "fixture", job: "checks", outcomesTo: "report" } : null,
      healthcheck: null,
    }),
  );
  return { config, recordKey };
}

function start(w: ReturnType<typeof world>, config: Config, recordKey: Key, guests: Guests, startSigner = async () => {}) {
  return launcher({
    config,
    exec,
    bucket: w.bucket,
    guests,
    keys: { record: recordKey.private, fetch: new Map(), secrets: new Map([["issues-token", path.join(w.dir, "issues-token")]]) },
    now: () => w.clock.now,
    log: () => {},
    startSigner,
  });
}

const jobsRun = (ran: { job: Record<string, unknown> }[]) => ran.map((r) => `${String(r.job.job)}@${String(r.job.ref)}`).sort();

test("the cloud runs every platform it can when no heartbeat exists, and stands off the Mac site's while one is fresh", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const fake = fakeGuests();
  const cloud = start(w, config, recordKey, fake.guests);
  await cloud.pass();
  await cloud.drain();
  assert.deepEqual(jobsRun(fake.ran), ["alerts@refs/heads/main", "checks@refs/heads/main"], "no heartbeat: every due job on its platforms (it has no Mac)");

  // A fresh heartbeat naming linux-x64 holds the next tip off; a stale one doesn't.
  w.origin.commit({ "README.md": "1\n" }, w.owner);
  await w.bucket.write("mac/heartbeat.json", JSON.stringify({ site: "mac", platforms: ["linux-x64", "linux-arm64", "macos-arm64"] }));
  w.clock.now += 20 * 60_000;
  assert.equal((await cloud.pass()).due, 0);
  w.clock.now += 11 * 60_000;
  await cloud.pass();
  await cloud.drain();
  assert.equal(fake.ran.length, 4, "a heartbeat 31 minutes old is stale: the cloud runs them");
});

test("the Mac site writes a heartbeat only while it can start a guest", async () => {
  const w = world();
  const { config, recordKey } = site(w, "mac", "tart");
  const down = start(w, config, recordKey, fakeGuests({ can: false }).guests);
  await down.pass();
  assert.equal(w.objects.has("mac/heartbeat.json"), false);
  const up = start(w, config, recordKey, fakeGuests({ can: true }).guests);
  await up.pass();
  await up.drain();
  assert.deepEqual(JSON.parse(w.objects.get("mac/heartbeat.json")!.data.toString()).platforms, ["linux-arm64", "macos-arm64"]);
});

test("two sites running the same job leave two records, each under its own prefix, and nothing else", async () => {
  const w = world();
  const tip = w.origin.head();
  const a = site(w, "cloud", "ec2");
  const b = site(w, "spare", "ec2");
  for (const [config, recordKey] of [[a.config, a.recordKey], [b.config, b.recordKey]] as const) {
    const ci = start(w, config, recordKey, fakeGuests().guests);
    await ci.pass();
    await ci.drain();
    await ci.upload();
  }
  const keys = [...w.objects.keys()].sort();
  assert.deepEqual(keys.filter((k) => k.includes("/records/fixture/checks/")), [`cloud/records/fixture/checks/${tip}.json`, `cloud/records/fixture/checks/${tip}.json.sig`, `spare/records/fixture/checks/${tip}.json`, `spare/records/fixture/checks/${tip}.json.sig`]);
  assert.deepEqual(keys.filter((k) => !/^(cloud|spare)\/(records|outputs)\/fixture\//.test(k)), [], "no lock, claim or other object");
});

test("a launcher killed mid-job leaves that job due again, and the next one runs it", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const stuck = fakeGuests({ hang: true });
  const first = start(w, config, recordKey, stuck.guests);
  await first.pass();
  for (let i = 0; i < 500 && stuck.ran.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stuck.ran.length, 2, "both guests started, and never end");
  // The first launcher is gone (its run never ends); a new one has only the records, and there are none.
  const next = fakeGuests();
  const second = start(w, config, recordKey, next.guests);
  second.load();
  await second.pass();
  await second.drain();
  assert.deepEqual(jobsRun(next.ran), ["alerts@refs/heads/main", "checks@refs/heads/main"]);
  const third = start(w, config, recordKey, fakeGuests().guests);
  third.load();
  assert.equal((await third.pass()).due, 0, "recorded now: not run again");
});

test("only the verified default tip's job gets its secret: not a branch's, and not an unverified tip's", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  w.origin.branch("topic");
  w.origin.commit({ "x.txt": "branch\n" }, null, "a branch");
  git(w.origin.dir, ["checkout", "-q", "main"]);
  const fake = fakeGuests();
  const cloud = start(w, config, recordKey, fake.guests);
  await cloud.pass();
  await cloud.drain();
  const alerts = (ref: string) => fake.ran.find((r) => r.job.job === "alerts" && r.job.ref === ref);
  assert.equal(alerts("refs/heads/main")?.secret, "synthetic-token\n");
  assert.equal(alerts("refs/heads/topic")?.secret, null);
  assert.deepEqual(alerts("refs/heads/main")?.job.vars, { GH_REPO: "owner/fixture" });

  w.origin.commit({ "y.txt": "unsigned on main\n" }, null, "unsigned");
  await cloud.pass();
  await cloud.drain();
  const latest = fake.ran.filter((r) => r.job.job === "alerts" && r.job.ref === "refs/heads/main").at(-1);
  assert.equal(latest?.job.commit, w.origin.head());
  assert.equal(latest?.secret, null);
});

test("records are signed with the site's key; a changed record doesn't verify", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const ci = start(w, config, recordKey, fakeGuests().guests);
  await ci.pass();
  await ci.drain();
  const file = path.join(config.stateDir, "bucket", "records", "fixture", "checks", `${w.origin.head()}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(record.outcome, "passed");
  assert.equal(record.commit, w.origin.head());
  assert.match(String(record.table), /^sha256:/);
  assert.match(String(record.log), /^sha256:/);
  const signers = path.join(w.dir, "record-signers");
  fs.writeFileSync(signers, `cloud ${recordKey.public}\n`);
  assert.equal(await verifyRecord(exec, file, { signers, site: "cloud" }), true);
  assert.equal(await verifyRecord(exec, file, { signers, site: "mac" }), false);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"passed"', '"failed"'));
  assert.equal(await verifyRecord(exec, file, { signers, site: "cloud" }), false);
});

test("a passing run of the signer's job on the default branch is proposed, and the signer started", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2", true);
  let started = 0;
  const fake = fakeGuests({ outputs: () => ({ "outputs/pin/": "", "outputs/pin/pin.json": "{}\n", "outputs/pin/main-sha": "x\n" }) });
  const ci = start(w, config, recordKey, fake.guests, async () => void started++);
  await ci.pass();
  await ci.drain();
  assert.equal(started, 1);
  assert.equal(JSON.parse(w.objects.get("cloud/signer/proposal.json")!.data.toString()).repository, "fixture");
  assert.ok(w.objects.has("cloud/signer/proposal.tar"));
});

test("a quiet check (its pin carried as ready/, no pin/) neither wakes the signer nor replaces the proposal waiting for it", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2", true);
  let started = 0;
  // The real shapes ci/run evaluate-check leaves: a full check's proposal, then a quiet hour's carried-forward outputs.
  let quiet = false;
  const fake = fakeGuests({ outputs: () => (quiet ? { "outputs/verdict": "changed\n", "outputs/ready/": "", "outputs/ready/pin.json": "{}\n", "outputs/ready/main-sha": "x\n", "outputs/ready/channel": "nightly\n" } : { "outputs/verdict": "changed\n", "outputs/pin/": "", "outputs/pin/pin.json": "{}\n", "outputs/pin/main-sha": "x\n", "outputs/pin/channel": "nightly\n" }) });
  const ci = start(w, config, recordKey, fake.guests, async () => void started++);
  await ci.pass();
  await ci.drain();
  assert.equal(started, 1);
  const proposal = w.objects.get("cloud/signer/proposal.tar")!.data;
  assert.ok(readTar(proposal)?.files.has("outputs/pin/pin.json"));
  quiet = true;
  w.origin.commit({ "x.txt": "next\n" }, w.owner, "next");
  w.clock.now += 60_000;
  await ci.pass();
  await ci.drain();
  assert.equal(fake.ran.filter((r) => r.job.job === "checks").length, 2, "the quiet check ran, and passed");
  assert.equal(started, 1, "the signer isn't woken");
  assert.ok(w.objects.get("cloud/signer/proposal.tar")!.data.equals(proposal), "the waiting proposal is untouched");
});

test("a guest past its deadline is killed and deleted, at either site", async () => {
  const calls: string[] = [];
  const now = NOW;
  const past = Math.floor((now - 60_000) / 1000);
  const future = Math.floor((now + 600_000) / 1000);
  const fakeExec: Exec = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "list") return { status: 0, stdout: JSON.stringify([{ Name: `ci-${past}-0123456789abcdef` }, { Name: `ci-${future}-fedcba9876543210` }, { Name: "base-linux" }]), stderr: "" };
    if (args.includes("describe-instances")) return { status: 0, stdout: JSON.stringify([["i-0aaaaaaaaaaaaaaa1", String(past)], ["i-0bbbbbbbbbbbbbbb2", String(future)]]), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const dir = scratch("reap");
  const { home, digest } = await tartHome("base-linux", "disk");
  await tartGuests(fakeExec, tartConfig(digest), dir, home).reap(now, false);
  assert.deepEqual(calls.filter((c) => c.startsWith("tart stop") || c.startsWith("tart delete")), [`tart stop ci-${past}-0123456789abcdef --timeout 0`, `tart delete ci-${past}-0123456789abcdef`]);
  calls.length = 0;
  await ec2Guests(fakeExec, ec2Config, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store: memoryBucket({ now }).bucket }).reap(now, false);
  assert.deepEqual(calls.filter((c) => c.includes("terminate-instances")), ["aws ec2 terminate-instances --instance-ids i-0aaaaaaaaaaaaaaa1 --output json"]);

  // A run that outlives its deadline is killed (tart run ends without a status) and its guest deleted.
  calls.length = 0;
  let clock = now;
  const killing: Exec = async (command, args) => {
    calls.push(`${command} ${args[0]}`);
    if (args[0] === "run") clock = now + 120_000;
    return { status: args[0] === "run" ? null : 0, stdout: "", stderr: "", timedOut: args[0] === "run" };
  };
  const tart = tartGuests(killing, tartConfig(digest), dir, home);
  const claim = tart.claim("linux-arm64", "small")!;
  const returned = await tart.run({ id: "0123456789abcdef", platform: "linux-arm64", size: "small", deadline: now + 60_000, input: dir, work: dir, outputBytes: 1024 }, claim, () => clock);
  assert.equal(returned.timedOut, true);
  assert.equal(returned.image, `base-linux@${digest}`, "the record names the image and its digest");
  assert.deepEqual(calls, ["tart clone", "tart set", "tart run", "tart stop", "tart delete"]);
  assert.equal(tart.claim("macos-arm64", "small"), null, "no image for it, and the one slot is still held until released");
  claim.release();
  assert.ok(tart.claim("linux-arm64", "small"));
});

test("records, outputs and logs older than keepDays are forgotten here and in memory, and never sent again", async () => {
  const w = world();
  const tip = w.origin.head();
  const { config, recordKey } = site(w, "mac", "tart", false, 8);
  // Guests that end at once, then (after the expiry) ones that never do, so no new record is written over the old.
  let current = fakeGuests().guests;
  const guests: Guests = { claim: (platform, size) => current.claim(platform, size), run: (run, claim, now) => current.run(run, claim, now), reap: async () => {}, canStart: async () => [] };
  // This Mac site serves linux-x64 here, so it runs the fixture's jobs.
  const mac = start(w, { ...config, tart: { ...config.tart!, images: { "linux-x64": { name: "base-linux", digest: SYNTHETIC } } as never } }, recordKey, guests);
  await mac.pass();
  await mac.drain();
  await mac.upload();
  const first = w.clock.now;
  const local = (kind: string, ext: string) => path.join(config.stateDir, "bucket", kind, "fixture", "checks", `${tip}${ext}`);
  const held = () => [local("records", ".json"), local("records", ".json.sig"), local("outputs", ".tar"), local("outputs", ".log")].filter((file) => fs.existsSync(file)).length;
  assert.equal(held(), 4);
  assert.ok(w.objects.has(`mac/records/fixture/checks/${tip}.json`));

  // Seven days on: kept, and not run again.
  w.clock.now += 7 * 86_400_000;
  assert.equal((await mac.pass()).due, 0);
  assert.equal(held(), 4);

  // Past eight days the bucket's lifecycle has expired its copies, and this site has let go of its own: on disk,
  // and in memory (the tip's jobs are due again), so its upload sends nothing old back.
  for (const k of [...w.objects.keys()]) if (/^mac\/(records|outputs)\//.test(k)) w.objects.delete(k);
  w.clock.now += 1.5 * 86_400_000;
  current = fakeGuests({ hang: true }).guests;
  const result = await mac.pass();
  assert.equal(result.due, 2, "forgotten in memory: checks and alerts are due again");
  assert.equal(held(), 0, "the local record, signature, archive and log are gone");
  await mac.upload();
  assert.deepEqual([...w.objects.keys()].filter((k) => /^mac\/(records|outputs)\//.test(k)), [], "nothing expired was uploaded again");
  assert.ok(first < w.clock.now);
});

test("a site keeping records for less than the longest timer's wait runs none of that repository's jobs", async () => {
  const weekly = { version: 1, jobs: { scan: { trigger: { schedule: "41 5 * * 1" }, platform: "linux-x64", size: "small", minutes: 60 } } };
  const w = world(weekly);
  const short = site(w, "cloud", "ec2", false, 7);
  const fake = fakeGuests();
  const refused = start(w, short.config, short.recordKey, fake.guests);
  const { problems } = await refused.pass();
  assert.equal(fake.ran.length, 0);
  assert.match(problems.join("\n"), /keepDays \(7\) is shorter than its timers need \(8 days\)/);
  const long = site(w, "spare", "ec2", false, 8);
  const ok = start(w, long.config, long.recordKey, fake.guests);
  await ok.pass();
  await ok.drain();
  assert.deepEqual(jobsRun(fake.ran), ["scan@refs/heads/main"]);
});

test("a heartbeat holds the cloud off only the platforms its site can serve: a stolen certificate claiming x64 holds nothing else off", async () => {
  const jobs = { version: 1, jobs: { x64: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10 }, arm: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-arm64", size: "small", minutes: 10 } } };
  const w = world(jobs);
  const { config, recordKey } = site(w, "cloud", "ec2", false, 14, ["linux-arm64", "macos-arm64"]);
  await w.bucket.write("mac/heartbeat.json", JSON.stringify({ site: "mac", platforms: ALL }));
  const fake = fakeGuests();
  const cloud = start(w, config, recordKey, fake.guests);
  await cloud.pass();
  await cloud.drain();
  assert.deepEqual(jobsRun(fake.ran), ["x64@refs/heads/main"], "x64 still runs; arm64 is the Mac site's while its heartbeat is fresh");
  w.clock.now += 31 * 60_000;
  await cloud.pass();
  await cloud.drain();
  assert.deepEqual(jobsRun(fake.ran), ["arm@refs/heads/main", "x64@refs/heads/main"], "stale: the cloud runs arm64 too");
});

test("guests that can't be accounted for hold every new start off, and the failure is said; once reaped, starts resume", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const fake = fakeGuests();
  let reapFails = true;
  const guests: Guests = { ...fake.guests, reap: async () => void (reapFails && (() => { throw new Error("terminate-instances failed"); })()) };
  const ci = start(w, config, recordKey, guests);
  const blocked = await ci.pass();
  await ci.drain();
  assert.equal(fake.ran.length, 0, "no guest started");
  assert.match(blocked.problems.join("\n"), /reaping failed, so no guest starts \(nor is vouched for\) this pass: .*terminate-instances failed/);
  reapFails = false;
  await ci.pass();
  await ci.drain();
  assert.equal(fake.ran.length, 2);

  // Each reaper's own failures: a failed listing, deletion or termination is an error, not an empty list.
  const failing = (fail: string): Exec => async (command, args) => {
    const call = `${command} ${args.join(" ")}`;
    if (call.includes(fail)) return { status: 1, stdout: "", stderr: `${fail} failed` };
    if (args[0] === "list") return { status: 0, stdout: JSON.stringify([{ Name: `ci-${Math.floor(NOW / 1000) - 60}-0123456789abcdef` }]), stderr: "" };
    if (args.includes("describe-instances")) return { status: 0, stdout: JSON.stringify([["i-0aaaaaaaaaaaaaaa1", String(Math.floor(NOW / 1000) - 60)]]), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const dir = scratch("reap-fail");
  await assert.rejects(tartGuests(failing("tart list"), tartConfig(SYNTHETIC), dir).reap(NOW, false), /tart list failed/);
  await assert.rejects(tartGuests(failing("tart delete"), tartConfig(SYNTHETIC), dir).reap(NOW, false), /couldn't be deleted: ci-/);
  const store = memoryBucket({ now: NOW }).bucket;
  await assert.rejects(ec2Guests(failing("describe-instances"), ec2Config, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store }).reap(NOW, false), /can't be accounted for/);
  await assert.rejects(ec2Guests(failing("terminate-instances"), ec2Config, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store }).reap(NOW, false), /terminating i-0aaaaaaaaaaaaaaa1 failed/);
});

test("after a crash: abandoned run folders go at start-up, and the cloud reaper deletes what dead guests left under their prefixes", async () => {
  const w = world();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const abandoned = path.join(config.stateDir, "runs", "0123456789abcdef", "in");
  fs.mkdirSync(abandoned, { recursive: true });
  fs.writeFileSync(path.join(abandoned, "secret"), "synthetic-token\n");
  const ci = start(w, config, recordKey, fakeGuests().guests);
  await ci.recover();
  assert.ok(!fs.existsSync(path.join(config.stateDir, "runs")), "the abandoned input, secret and all, is gone");

  const { bucket, objects } = memoryBucket({ now: NOW });
  for (const id of ["i-0aaaaaaaaaaaaaaa1", "i-0ccccccccccccccc3"]) for (const file of ["in/secret", "in/job.json", "out.tar"]) await bucket.write(`cloud/guests/AROAFIXTUREFIXTURE:${id}/${file}`, "x");
  // i-0aaa... is past its deadline and terminated now; i-0ccc... is long gone; neither is alive, so both prefixes go.
  const exec2: Exec = async (_command, args) => ({ status: 0, stdout: args.includes("describe-instances") ? JSON.stringify([["i-0aaaaaaaaaaaaaaa1", String(Math.floor(NOW / 1000) - 60)], ["i-0bbbbbbbbbbbbbbb2", String(Math.floor(NOW / 1000) + 600)]]) : "", stderr: "" });
  await bucket.write("cloud/guests/AROAFIXTUREFIXTURE:i-0bbbbbbbbbbbbbbb2/in/job.json", "alive");
  await ec2Guests(exec2, ec2Config, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store: bucket }).reap(NOW, false);
  assert.deepEqual([...objects.keys()], ["cloud/guests/AROAFIXTUREFIXTURE:i-0bbbbbbbbbbbbbbb2/in/job.json"], "only the live guest's input stays");
});

test("a record whose signing failed, or that a crash left unsigned, is no record: the job stays due, and nothing unsigned is sent", async () => {
  const w = world();
  const tip = w.origin.head();
  const { config, recordKey } = site(w, "cloud", "ec2");
  const ci = launcher({ config, exec, bucket: w.bucket, guests: fakeGuests().guests, keys: { record: path.join(w.dir, "no-such-key"), fetch: new Map(), secrets: new Map() }, now: () => w.clock.now, log: () => {}, startSigner: async () => {} });
  await ci.pass();
  await ci.drain();
  await ci.upload();
  const records = path.join(config.stateDir, "bucket", "records");
  const found = fs.existsSync(records) ? fs.readdirSync(records, { recursive: true }).map(String).filter((name) => name.endsWith(".json")) : [];
  assert.deepEqual(found, [], "no record on disk without its signature");
  assert.deepEqual([...w.objects.keys()].filter((k) => k.includes("/records/")), [], "and none in the bucket");
  w.clock.now += 2 * 60_000;
  assert.equal((await ci.pass()).due, 2, "still due");

  // A crash between writing a record and signing it (the old way) leaves one without a .sig; and outputs without a record.
  const dir = path.join(records, "fixture", "checks");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${tip}.json`), JSON.stringify({ job: "checks", key: tip, commit: tip, ref: "refs/heads/main", ended: new Date(w.clock.now).toISOString() }));
  const outputs = path.join(config.stateDir, "bucket", "outputs", "fixture", "checks");
  fs.mkdirSync(outputs, { recursive: true });
  fs.writeFileSync(path.join(outputs, `${tip}.tar`), "orphan");
  const next = start(w, config, recordKey, fakeGuests({ hang: true }).guests);
  next.load();
  assert.ok(!fs.existsSync(path.join(dir, `${tip}.json`)) && !fs.existsSync(path.join(outputs, `${tip}.tar`)), "the unsigned record and the orphaned outputs are gone");
  assert.equal((await next.pass()).due, 2);
});

test("the Mac site starts no guest below its disk floor, and vouches only on evidence that each platform's guest can start", async () => {
  const dir = scratch("floor");
  const { home, digest } = await tartHome("base-linux", "disk");
  assert.equal(tartGuests(exec, tartConfig(digest, 10_000_000), dir, home).claim("linux-arm64", "small"), null, "no claim below the floor");
  assert.deepEqual(await tartGuests(exec, tartConfig(digest, 10_000_000), dir, home).canStart(), []);
  assert.ok(tartGuests(exec, tartConfig(digest), dir, home).claim("linux-arm64", "small"), "a claim above it");
  // A clone that works is no evidence: the probe guest has to start and still be running.
  const probing = (runStatus: number | null, timedOut = false): Exec => async (_command, args) => ({ status: args[0] === "run" ? runStatus : 0, stdout: "", stderr: "", timedOut: args[0] === "run" && timedOut });
  assert.deepEqual(await tartGuests(probing(1), tartConfig(digest), dir, home).canStart(), [], "tart run failed at once (a locked keychain, no Softnet)");
  assert.deepEqual(await tartGuests(probing(0), tartConfig(digest), dir, home).canStart(), [], "the guest stopped by itself before the probe's time");
  assert.deepEqual(await tartGuests(probing(null), tartConfig(digest), dir, home).canStart(), [], "killed by some other signal before its time");
  assert.deepEqual(await tartGuests(probing(null, true), tartConfig(digest), dir, home).canStart(), ["linux-arm64"], "still running when the probe's own deadline stopped it");
});

test("a base image is checked against its configured digest before a guest is cloned: a replacement under the same name is refused", async () => {
  const first = await tartHome("base-linux", "one disk");
  const second = await tartHome("base-linux", "another disk");
  assert.notEqual(first.digest, second.digest);
  const calls: string[] = [];
  const logging: Exec = async (command, args) => (calls.push(`${command} ${args[0]}`), { status: args[0] === "run" ? 0 : 0, stdout: "", stderr: "" });
  const dir = scratch("digest");
  // Configured for the first image, but the second sits under its name.
  const tart = tartGuests(logging, tartConfig(first.digest), dir, second.home);
  const claim = tart.claim("linux-arm64", "small")!;
  await assert.rejects(tart.run({ id: "0123456789abcdef", platform: "linux-arm64", size: "small", deadline: NOW + 60_000, input: dir, work: dir, outputBytes: 1024 }, claim, () => NOW), /base image base-linux isn't the configured sha256:/);
  assert.ok(!calls.includes("tart clone"), "nothing was cloned from it");
});

test("a probe is a guest like a job's: a claimed slot and its limits, a name the reaper knows, and no evidence from an early death", async () => {
  const dir = scratch("probe");
  const { home, digest } = await tartHome("base-linux", "disk");
  const calls: string[] = [];
  // The real exec, with tart's run stood in for by `runner`: a process that dies at once, or one still running at the probe's deadline.
  const tartWith = (runner: string[]): Exec => async (command, args, options) => {
    calls.push(`${command} ${args.join(" ")}`);
    return args[0] === "run" ? exec(runner[0]!, runner.slice(1), options) : { status: 0, stdout: "", stderr: "" };
  };
  const killedAtOnce = tartGuests(tartWith(["bash", "-c", "kill -9 $$"]), tartConfig(digest), dir, home);
  assert.deepEqual(await killedAtOnce.canStart(), [], "a runner killed by a signal before its time is no evidence");
  const probe = calls.find((call) => call.startsWith("tart set "));
  assert.match(probe ?? "", /^tart set ci-\d{10}-[0-9a-f]{16} --cpu 2 --memory 4096$/, "the probe is named for the reaper and held to its slot's limits");
  assert.ok(calls.some((call) => call.startsWith("tart delete ci-")), "and deleted");

  // With every slot held, there's no probe at all.
  calls.length = 0;
  const full = tartGuests(tartWith(["true"]), tartConfig(digest), dir, home);
  const held = full.claim("linux-arm64", "small")!;
  assert.deepEqual(await full.canStart(), []);
  assert.ok(!calls.some((call) => call.startsWith("tart clone")), "no probe beside a full house");
  held.release();

  // A probe still running at its deadline is evidence (this waits out the 20-second readiness interval).
  const surviving = tartGuests(tartWith(["sleep", "60"]), tartConfig(digest), dir, home);
  assert.deepEqual(await surviving.canStart(), ["linux-arm64"]);
  assert.ok(surviving.claim("linux-arm64", "small"), "its slot was released");

  // An abandoned probe (its launcher died) is reaped at start-up like any guest.
  const left = `ci-${Math.floor(NOW / 1000) + 600}-0123456789abcdef`;
  calls.length = 0;
  const listing: Exec = async (command, args) => (calls.push(`${command} ${args.join(" ")}`), { status: 0, stdout: args[0] === "list" ? JSON.stringify([{ Name: left }]) : "", stderr: "" });
  await tartGuests(listing, tartConfig(digest), dir, home).reap(NOW, true);
  assert.ok(calls.includes(`tart delete ${left}`));
});

test("while a reap fails, the Mac site neither probes nor writes a heartbeat; once it succeeds, both resume", async () => {
  const w = world();
  const { config, recordKey } = site(w, "mac", "tart");
  let reapFails = true;
  let probes = 0;
  const fake = fakeGuests();
  const guests: Guests = { ...fake.guests, reap: async () => void (reapFails && (() => { throw new Error("tart delete failed"); })()), canStart: async () => (probes++, ["linux-arm64"]) };
  const mac = start(w, config, recordKey, guests);
  const failed = await mac.pass();
  assert.match(failed.problems.join("\n"), /reaping failed/);
  assert.equal(probes, 0, "no readiness probe");
  assert.equal(w.objects.has("mac/heartbeat.json"), false, "no heartbeat");
  reapFails = false;
  w.clock.now += 5 * 60_000;
  await mac.pass();
  assert.equal(probes, 1);
  assert.deepEqual(JSON.parse(w.objects.get("mac/heartbeat.json")!.data.toString()).platforms, ["linux-arm64"]);
});

test("a guest whose deletion or termination failed at its end holds new starts and vouching off, and is retried until it goes", async () => {
  const dir = scratch("stuck");
  const { home, digest } = await tartHome("base-linux", "disk");
  let deletes = false;
  const tartExec: Exec = async (_command, args) => ({ status: args[0] === "delete" && !deletes ? 1 : args[0] === "list" ? 0 : 0, stdout: args[0] === "list" ? "[]" : "", stderr: "" });
  const tart = tartGuests(tartExec, tartConfig(digest), dir, home);
  const claim = tart.claim("linux-arm64", "small")!;
  await tart.run({ id: "0123456789abcdef", platform: "linux-arm64", size: "small", deadline: NOW + 600_000, input: dir, work: dir, outputBytes: 1024 }, claim, () => NOW);
  claim.release();
  assert.equal(tart.claim("linux-arm64", "small"), null, "no replacement while the old guest is still there, though its deadline is ahead");
  assert.deepEqual(await tart.canStart(), []);
  await assert.rejects(tart.reap(NOW, false), /guests couldn't be deleted: ci-\d{10}-0123456789abcdef/);
  deletes = true;
  await tart.reap(NOW, false);
  assert.ok(tart.claim("linux-arm64", "small"), "once deleted, starts resume");

  let terminates = false;
  const store = memoryBucket({ now: NOW }).bucket;
  const ec2Exec: Exec = async (_command, args) => {
    if (args.includes("run-instances")) return { status: 0, stdout: JSON.stringify(["i-0aaaaaaaaaaaaaaa1", "ami-0fixture"]), stderr: "" };
    if (args.includes("terminate-instances")) return { status: terminates ? 0 : 1, stdout: "", stderr: "" };
    if (args.includes("describe-instances") && args.includes("--instance-ids")) return { status: 0, stdout: JSON.stringify("terminated"), stderr: "" };
    return { status: 0, stdout: "[]", stderr: "" };
  };
  const cloud = ec2Guests(ec2Exec, { ...ec2Config, templates: { "linux-x64": { small: ["guest"] } } }, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store, wait: async () => {} });
  const room = cloud.claim("linux-x64", "small")!;
  fs.mkdirSync(path.join(dir, "in"), { recursive: true });
  await cloud.run({ id: "0123456789abcdef", platform: "linux-x64", size: "small", deadline: NOW + 600_000, input: path.join(dir, "in"), work: dir, outputBytes: 1024 }, room, () => NOW);
  room.release();
  assert.equal(cloud.claim("linux-x64", "small"), null, "no replacement while the old instance may still run");
  await assert.rejects(cloud.reap(NOW, false), /terminating i-0aaaaaaaaaaaaaaa1 failed/);
  terminates = true;
  await cloud.reap(NOW, false);
  assert.ok(cloud.claim("linux-x64", "small"));
});

/**
 * A cloud site whose `run-instances` answers per launch template (`zones`: template -> its answer), and what it was
 * asked: the templates tried in order, each launch's user data and tags, and the instances terminated.
 */
function zonedCloud(zones: Record<string, { status: number | null; stdout?: string; stderr?: string; timedOut?: boolean }>) {
  const dir = scratch("zones");
  const store = memoryBucket({ now: NOW }).bucket;
  const tried: string[] = [];
  const launches: string[][] = [];
  const terminated: string[] = [];
  const ec2Exec: Exec = async (_command, args) => {
    if (args.includes("run-instances")) {
      const template = String(args[args.indexOf("--launch-template") + 1]).replace("LaunchTemplateName=", "");
      tried.push(template);
      launches.push([...args].filter((arg) => !arg.startsWith("LaunchTemplateName=")));
      const answer = zones[template]!;
      return { stdout: "", stderr: "", ...answer };
    }
    if (args.includes("terminate-instances")) return (terminated.push(...args.slice(args.indexOf("--instance-ids") + 1).filter((arg) => arg.startsWith("i-"))), { status: 0, stdout: "", stderr: "" });
    if (args.includes("describe-instances") && args.includes("--instance-ids")) return { status: 0, stdout: JSON.stringify("terminated"), stderr: "" };
    return { status: 0, stdout: "[]", stderr: "" };
  };
  const cloud = ec2Guests(ec2Exec, { ...ec2Config, templates: { "linux-x64": { small: Object.keys(zones) } } }, { site: "cloud", region: "zz-test-1", bucket: "example-ci-bucket", store, wait: async () => {} });
  fs.mkdirSync(path.join(dir, "in"), { recursive: true });
  const start = async () => {
    const room = cloud.claim("linux-x64", "small")!;
    try {
      return await cloud.run({ id: "0123456789abcdef", platform: "linux-x64", size: "small", deadline: NOW + 600_000, input: path.join(dir, "in"), work: dir, outputBytes: 1024 }, room, () => NOW);
    } finally {
      room.release();
    }
  };
  return { cloud, store, tried, launches, terminated, start };
}

const NO_CAPACITY = { status: 254, stderr: "An error occurred (InsufficientInstanceCapacity) when calling the RunInstances operation (reached max retries: 2): We currently do not have sufficient m7g.medium capacity in the Availability Zone you requested." };
const LAUNCHED = { status: 0, stdout: JSON.stringify(["i-0bbbbbbbbbbbbbbb2", "ami-0fixture"]) };

test("a capacity refusal in the first zone tries the next zone's template, which starts the guest, with the same claim, deadline and tags", async () => {
  const z = zonedCloud({ "guest-x64-small-a": NO_CAPACITY, "guest-x64-small-b": LAUNCHED, "guest-x64-small-c": LAUNCHED });
  const ran = await z.start();
  assert.deepEqual(z.tried, ["guest-x64-small-a", "guest-x64-small-b"], "the next zone only after a capacity refusal, and no further once one starts");
  assert.deepEqual(z.launches[1], z.launches[0], "the same user data and tags at launch in each zone");
  assert.equal(ran.timedOut, false);
  assert.deepEqual(z.terminated, ["i-0bbbbbbbbbbbbbbb2"], "the guest that started is cleaned up as before");
  assert.deepEqual(await z.store.list("cloud/guests/", 1000), []);
  assert.ok(z.cloud.claim("linux-x64", "small"), "the one slot is free again");
});

test("with every zone refused for capacity, the start fails and nothing is left running", async () => {
  const z = zonedCloud({ "guest-x64-small-a": NO_CAPACITY, "guest-x64-small-b": NO_CAPACITY, "guest-x64-small-c": NO_CAPACITY });
  await assert.rejects(z.start(), /run-instances/);
  assert.deepEqual(z.tried, ["guest-x64-small-a", "guest-x64-small-b", "guest-x64-small-c"], "each zone once, in order");
  assert.deepEqual(z.terminated, [], "nothing launched, nothing to terminate");
  assert.deepEqual(await z.store.list("cloud/guests/", 1000), []);
  assert.ok(z.cloud.claim("linux-x64", "small"), "the slot is free, and nothing is held as stuck");
  await z.cloud.reap(NOW, false);
});

test("after a timeout or any other failure in the first zone, no other zone is tried: one may be starting", async () => {
  for (const ambiguous of [{ status: null, timedOut: true }, { status: 254, stderr: "An error occurred (RequestLimitExceeded) when calling the RunInstances operation: Request limit exceeded." }, { status: 255, stderr: "Could not connect to the endpoint URL" }, { status: 0, stdout: "not json" }]) {
    const z = zonedCloud({ "guest-x64-small-a": ambiguous, "guest-x64-small-b": LAUNCHED });
    await assert.rejects(z.start(), Error, JSON.stringify(ambiguous));
    assert.deepEqual(z.tried, ["guest-x64-small-a"], `${JSON.stringify(ambiguous)}: the start fails, as before; no second launch in another zone`);
    assert.ok(z.cloud.claim("linux-x64", "small"));
  }
});

test("a site's guest launch templates are a list of one to eight names, each once: a single name is refused", () => {
  const w = world();
  let n = 0;
  // A site of its own each time: each makes its own record key.
  const parse = (small: unknown) => site(w, `cloud${++n}`, "ec2", false, 14, ALL, { "linux-x64": { small } }).config;
  assert.deepEqual(parse(["guest-x64-small-a", "guest-x64-small-b"]).ec2?.templates["linux-x64"]?.small, ["guest-x64-small-a", "guest-x64-small-b"]);
  for (const [bad, why] of [["guest-x64-small", /one to eight launch template names/], [[], /one to eight/], [Array.from({ length: 9 }, (_, i) => `guest-${i}`), /one to eight/], [["guest-a", "guest-a"], /each once/], [["bad name!"], /templates\.linux-x64\.small\[0\]: not an allowed string/]] as [unknown, RegExp][]) {
    assert.throws(() => parse(bad), why, JSON.stringify(bad));
  }
});

test("a run whose record couldn't be signed leaves nothing in the upload folder, so nothing outlives keepDays or is sent again", async () => {
  const w = world();
  const { config } = site(w, "cloud", "ec2", false, 8);
  const ci = launcher({ config, exec, bucket: w.bucket, guests: fakeGuests().guests, keys: { record: path.join(w.dir, "no-such-key"), fetch: new Map(), secrets: new Map() }, now: () => w.clock.now, log: () => {}, startSigner: async () => {} });
  await ci.pass();
  await ci.drain();
  const tree = path.join(config.stateDir, "bucket");
  const files = () => (fs.existsSync(tree) ? fs.readdirSync(tree, { recursive: true }).map(String).filter((name) => fs.statSync(path.join(tree, name)).isFile()) : []);
  assert.deepEqual(files(), [], "no archive, log or record");
  assert.deepEqual(fs.readdirSync(path.join(config.stateDir, "runs")), [], "and the run's own folder is gone");
  // Nine days on, with no restart: still nothing to expire, and the upload recreates nothing.
  w.clock.now += 9 * 86_400_000;
  await ci.upload();
  assert.deepEqual([...w.objects.keys()].filter((k) => /\/(records|outputs)\//.test(k)), []);
});

test("every guest Tart starts, a job's or a probe, has Softnet block the host but for DNS", async () => {
  const dir = scratch("softnet");
  const { home, digest } = await tartHome("base-linux", "disk");
  const runs: string[][] = [];
  const recording: Exec = async (_command, args) => {
    if (args[0] === "run") runs.push([...args]);
    return { status: args[0] === "run" ? 0 : 0, stdout: "", stderr: "", timedOut: args[0] === "run" && !args.some((a) => a.startsWith("--dir=")) };
  };
  const tart = tartGuests(recording, tartConfig(digest), dir, home);
  const claim = tart.claim("linux-arm64", "small")!;
  await tart.run({ id: "0123456789abcdef", platform: "linux-arm64", size: "small", deadline: NOW + 600_000, input: dir, work: dir, outputBytes: 1024 }, claim, () => NOW);
  claim.release();
  assert.deepEqual(await tart.canStart(), ["linux-arm64"]);
  assert.equal(runs.length, 2, "a job's run and a probe's");
  for (const args of runs) {
    assert.ok(args.includes("--net-softnet"), args.join(" "));
    assert.ok(args.includes("--net-softnet-block=@host"), args.join(" "));
    assert.ok(args.includes("--net-softnet-allow=out proto udp @host port 53,out proto tcp @host port 53"), args.join(" "));
    assert.ok(!args.some((a) => /^--net-(?!softnet)/.test(a) || a.includes("0.0.0.0/0")), "no other network, and nothing opened wider");
  }
});

test("a probe that survived but couldn't be deleted is no evidence: the failure is said, no heartbeat, no new start, until a reap deletes it", async () => {
  const w = world();
  const { config, recordKey } = site(w, "mac", "tart");
  const { home, digest } = await tartHome("base-linux", "disk");
  let deletes = false;
  const tartExec: Exec = async (_command, args) => ({ status: args[0] === "delete" && !deletes ? 1 : args[0] === "run" ? null : 0, stdout: args[0] === "list" ? "[]" : "", stderr: "", timedOut: args[0] === "run" });
  const tart = tartGuests(tartExec, tartConfig(digest), config.stateDir, home);
  const mac = start(w, config, recordKey, tart);
  const failed = await mac.pass();
  assert.match(failed.problems.join("\n"), /no heartbeat: Error: probe guests couldn't be deleted: ci-\d{10}-[0-9a-f]{16}/);
  assert.equal(w.objects.has("mac/heartbeat.json"), false, "no heartbeat");
  assert.equal(tart.claim("linux-arm64", "small"), null, "no new start");
  deletes = true;
  w.clock.now += 5 * 60_000;
  const recovered = await mac.pass();
  assert.deepEqual(recovered.problems, []);
  assert.deepEqual(JSON.parse(w.objects.get("mac/heartbeat.json")!.data.toString()).platforms, ["linux-arm64"]);
  assert.ok(tart.claim("linux-arm64", "small"), "starts resume");
});

test("a repository no longer watched still has its records, outputs and logs expired here, and nothing of it is sent again", async () => {
  const w = world();
  const tip = w.origin.head();
  const { config, recordKey } = site(w, "cloud", "ec2", false, 8);
  const first = start(w, config, recordKey, fakeGuests().guests);
  await first.pass();
  await first.drain();
  await first.upload();
  const tree = path.join(config.stateDir, "bucket");
  const kept = () => fs.readdirSync(tree, { recursive: true }).map(String).filter((name) => name.includes(`${path.sep}fixture${path.sep}`) && fs.statSync(path.join(tree, name)).isFile());
  assert.equal(kept().filter((name) => name.includes(tip)).length, 8, "checks and alerts: record, signature, archive and log each");
  // The repository is dropped from the configuration; nine days on, the bucket's lifecycle has expired its copies.
  const other = repository(path.join(w.dir, "other"));
  other.commit({ ".allowed_signers": `${signersLine("blacksand-owner", w.owner)}\n`, "ci/jobs.json": `${JSON.stringify({ version: 1, jobs: {} })}\n` }, w.owner, "first");
  const without = { ...config, repositories: [{ ...config.repositories[0]!, name: "other", url: `file://${other.dir}` }] };
  w.clock.now += 9 * 86_400_000;
  for (const k of [...w.objects.keys()]) if (k.includes("/fixture/")) w.objects.delete(k);
  const restarted = start(w, without, recordKey, fakeGuests().guests);
  restarted.load();
  await restarted.pass();
  assert.deepEqual(kept(), [], "expired here too");
  await restarted.upload();
  assert.deepEqual([...w.objects.keys()].filter((k) => k.includes("/fixture/")), [], "nothing recreated");
});

test("with main's newest table malformed, alerts still run the verified tip with their secret and the evaluation's outputs, after a restart too", async () => {
  const jobs = { version: 1, jobs: { evaluate: { trigger: { schedule: "23 * * * *" }, platform: "linux-x64", size: "small", minutes: 60 }, alerts: { platform: "linux-x64", size: "small", minutes: 20, needs: ["evaluate"], secret: "issues-token" } } };
  for (const signed of [true, false]) {
    const w = world(jobs);
    const a = w.origin.head();
    const { config, recordKey } = site(w, "cloud", "ec2");
    // The evaluation on A, then a launcher that stops (as if restarted) before alerts run.
    const evaluating = fakeGuests({ outputs: () => ({ "outputs/exit": "0\n" }) });
    const first = start(w, config, recordKey, evaluating.guests);
    await first.pass();
    await first.drain();
    assert.deepEqual(jobsRun(evaluating.ran), ["evaluate@refs/heads/main"]);
    // main moves to B, whose table is malformed: owner-signed (verified) or not.
    const b = w.origin.commit({ "ci/jobs.json": "{ not json\n" }, signed ? w.owner : null, "B");
    const fake = fakeGuests();
    const second = start(w, config, recordKey, fake.guests);
    second.load();
    await second.pass();
    await second.drain();
    const alerts = fake.ran.find((r) => r.job.job === "alerts");
    assert.ok(alerts, "alerts ran");
    assert.deepEqual(alerts.needs, ["evaluate.tar"], "with the evaluation's outputs");
    if (signed) {
      assert.equal(alerts.job.commit, b, "on the verified tip, B");
      assert.equal(alerts.secret, "synthetic-token\n", "with its secret");
    } else {
      assert.equal(alerts.job.commit, a, "an unverified B: on the last verified commit");
      assert.equal(alerts.secret, null, "and no secret");
    }
  }
});

test("a guest gets another job's last outputs for <job>@last, and the signer's outcomes only for the job the configuration names", async () => {
  const jobs = { version: 1, jobs: { check: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10 }, report: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10, needs: ["check@last"] }, other: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10 } } };
  const w = world(jobs);
  const { config, recordKey } = site(w, "cloud", "ec2", true);
  await w.bucket.write("signer/outcomes/20261111T0100Z-1.json", JSON.stringify({ result: "published", commit: "a".repeat(40) }));
  // check runs first, on the tip; then, on a new tip, report gets check's last outputs (the old tip's) without waiting.
  const seen: Record<string, { needs: string[]; outcomes: string[] }> = {};
  const guests: Guests = {
    claim: () => ({ slot: 0, release() {} }),
    async run(run) {
      const job = String((JSON.parse(fs.readFileSync(path.join(run.input, "job.json"), "utf8")) as { job: string }).job);
      const outcomes = fs.existsSync(path.join(run.input, "outcomes")) ? fs.readdirSync(path.join(run.input, "outcomes")) : [];
      seen[job] = { needs: fs.readdirSync(path.join(run.input, "needs")), outcomes };
      return { archive: ustar({ "result.json": '{"exit":0}', log: "", "outputs/": "", [`outputs/${job}`]: "" }), timedOut: false, image: "fixture-image" };
    },
    reap: async () => {},
    canStart: async () => [],
  };
  const ci = start(w, config, recordKey, guests);
  await ci.pass();
  await ci.drain();
  w.origin.commit({ "x.txt": "next\n" }, w.owner, "next");
  w.clock.now += 60_000;
  await ci.pass();
  await ci.drain();
  assert.deepEqual(seen.report?.needs, ["check@last.tar"], "check's last outputs, under their own name");
  assert.deepEqual(seen.report?.outcomes, ["20261111T0100Z-1.json"], "the job the configuration names gets the outcomes");
  assert.deepEqual(seen.other?.outcomes, [], "no other job does");
  assert.deepEqual(seen.check?.outcomes, []);
});

test("a run's last outputs are the latest passed run's: a failed run never stands in for them", async () => {
  const jobs = { version: 1, jobs: { watch: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10, needs: ["watch"] } } };
  const w = world(jobs);
  const { config, recordKey } = site(w, "cloud", "ec2");
  let exit = 0;
  const got: string[][] = [];
  const guests: Guests = {
    claim: () => ({ slot: 0, release() {} }),
    async run(run) {
      const tar = path.join(run.input, "needs", "watch.tar");
      got.push(fs.existsSync(tar) ? [...(readTar(fs.readFileSync(tar))?.names ?? [])].filter((name) => name.startsWith("outputs/state-")) : []);
      return { archive: ustar({ "result.json": `{"exit":${exit}}`, log: "", "outputs/": "", [`outputs/state-${got.length}`]: "" }), timedOut: false, image: "fixture-image" };
    },
    reap: async () => {},
    canStart: async () => [],
  };
  const ci = start(w, config, recordKey, guests);
  const next = async (code: number) => {
    exit = code;
    w.origin.commit({ "x.txt": `${got.length}\n` }, w.owner, "next");
    w.clock.now += 60_000;
    await ci.pass();
    await ci.drain();
  };
  await next(0);
  await next(1);
  await next(0);
  assert.deepEqual(got[0], [], "the first run has no last outputs");
  assert.deepEqual(got[1], ["outputs/state-1"], "the second gets the first's");
  assert.deepEqual(got[2], ["outputs/state-1"], "the third gets the first's too: the second failed");
});

test("an unsigned branch's outputs never become a main run's last outputs, whatever they say", async () => {
  const jobs = { version: 1, jobs: { report: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "small", minutes: 10, needs: ["report"] } } };
  const w = world(jobs);
  const { config, recordKey } = site(w, "cloud", "ec2");
  const got: { ref: string; last: string[] }[] = [];
  const guests: Guests = {
    claim: () => ({ slot: 0, release() {} }),
    async run(run) {
      const job = JSON.parse(fs.readFileSync(path.join(run.input, "job.json"), "utf8")) as { ref: string };
      const tar = path.join(run.input, "needs", "report.tar");
      got.push({ ref: job.ref, last: fs.existsSync(tar) ? [...(readTar(fs.readFileSync(tar))?.names ?? [])].filter((name) => name.startsWith("outputs/state-")) : [] });
      const state = job.ref === "refs/heads/main" ? `state-main-${got.length}` : "state-forged";
      return { archive: ustar({ "result.json": '{"exit":0}', log: "", "outputs/": "", [`outputs/${state}`]: "" }), timedOut: false, image: "fixture-image" };
    },
    reap: async () => {},
    canStart: async () => [],
  };
  const ci = start(w, config, recordKey, guests);
  await ci.pass();
  await ci.drain();
  // An unsigned branch, and a request to run report on it: its guest passes, with forged state.
  w.origin.branch("feature");
  w.origin.commit({ "x.txt": "forged\n" }, null, "unsigned");
  git(w.origin.dir, ["checkout", "-q", "main"]);
  await w.bucket.write("requests/forge.json", JSON.stringify({ repository: "fixture", job: "report", ref: "refs/heads/feature" }));
  w.clock.now += 60_000;
  await ci.pass();
  await ci.drain();
  assert.equal(got.at(-1)?.ref, "refs/heads/feature", "the branch run happened, and passed");
  // The next main run gets main's last state, never the branch's newer one.
  w.origin.commit({ "y.txt": "next\n" }, w.owner, "next");
  w.clock.now += 60_000;
  await ci.pass();
  await ci.drain();
  assert.equal(got.at(-1)?.ref, "refs/heads/main");
  assert.deepEqual(got.at(-1)?.last, ["outputs/state-main-1"]);
});
