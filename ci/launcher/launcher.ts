// One pass of the launcher: reap guests past their deadline; fetch and check each
// repository; work out what's due (due.ts) on the platforms this site may run (all
// of its own but those a fresh heartbeat elsewhere vouches for); start what fits;
// write the heartbeat when it can start a guest; upload. A run that couldn't start
// leaves no record, so it's due again. No lock: two sites running one job leave
// two records, each under its own prefix (docs/ci/README.md).

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type { Bucket } from "./bucket.ts";
import { platformsOf, type Config, type Repository } from "./config.ts";
import { dueWork, runId, type Due, type Records, type Request } from "./due.ts";
import type { Exec } from "./exec.ts";
import type { Claim, Guests } from "./guests.ts";
import { digest, judge, readTar, signRecord, type JobRecord } from "./record.ts";
import { bundle, changedSince, fetchMirror, onMain, treeOf, view, type View } from "./repo.ts";
import { keepNeeded, type Platform } from "./table.ts";

export interface Deps {
  config: Config;
  exec: Exec;
  bucket: Bucket;
  guests: Guests;
  /** Files: the site's record-signing key; per repository, its fetch key and known hosts; per secret name, the secret. */
  keys: { record: string; fetch: Map<string, { key: string | null; knownHosts: string | null }>; secrets: Map<string, string> };
  now(): number;
  log(line: string): void;
  /** Starts the signer (sets its group to 1). */
  startSigner(): Promise<void>;
}

export interface PassResult {
  /** Runs due on this site's platforms now, started or waiting for room. */
  due: number;
  started: number;
  running: number;
  problems: string[];
}

/** `text` as JSON, or null when it isn't. */
const json = (text: string | undefined): unknown => {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
};

const REQUEST = /^requests\/([A-Za-z0-9._-]{1,64})\.json$/;
const BACKOFF_MS = [60_000, 300_000, 900_000, 1_800_000];

export function launcher(deps: Deps) {
  const { config, bucket, guests, log } = deps;
  const local = path.join(config.stateDir, "bucket");
  const records = new Map<string, Records>(config.repositories.map((repo) => [repo.name, new Map()]));
  const running = new Map<string, Promise<void>>();
  const failed = new Map<string, { count: number; until: number }>();
  let lastHeartbeat = -Infinity;

  const place = (kind: "records" | "outputs", repo: string, job: string, key: string, ext: string) => path.join(local, kind, repo, job, `${key}${ext}`);
  const remember = (repo: string, record: Pick<JobRecord, "job" | "key" | "commit" | "ref" | "ended" | "outcome">) => {
    const jobs = records.get(repo)!;
    if (!jobs.has(record.job)) jobs.set(record.job, new Map());
    jobs.get(record.job)!.set(record.key, { commit: record.commit, ref: record.ref, ended: Date.parse(record.ended), passed: record.outcome === "passed" });
  };

  /**
   * Forgets records, outputs and logs older than keepDays, on disk and in memory. The bucket's lifecycle
   * expires them no sooner (it counts from the upload, which is after the run ended), so nothing gone here
   * is sent again.
   */
  function expire() {
    const cutoff = deps.now() - config.keepDays * 86_400_000;
    for (const [repo, jobs] of records) {
      for (const [job, keys] of jobs) {
        for (const [key, info] of keys) {
          if (info.ended >= cutoff) continue;
          for (const file of [place("records", repo, job, key, ".json"), place("records", repo, job, key, ".json.sig"), place("outputs", repo, job, key, ".tar"), place("outputs", repo, job, key, ".log")]) fs.rmSync(file, { force: true });
          keys.delete(key);
        }
      }
    }
  }

  /**
   * Reads the records this site holds on disk (in the cloud, first copied down from its prefix), for every repository
   * there, watched or no longer, so expire() keeps them all to keepDays. A record without its signature (or unreadable)
   * is no record, and outputs without a record are what a crash left: both go, so the job is due again.
   */
  function load() {
    const listed = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    for (const repo of new Set([...records.keys(), ...listed(path.join(local, "records")), ...listed(path.join(local, "outputs"))])) {
      if (!records.has(repo)) records.set(repo, new Map());
      for (const kind of ["records", "outputs"] as const) {
        for (const job of listed(path.join(local, kind, repo))) {
          for (const file of fs.readdirSync(path.join(local, kind, repo, job))) {
            const full = path.join(local, kind, repo, job, file);
            const record = kind === "records" && file.endsWith(".json") && fs.existsSync(`${full}.sig`) ? (json(fs.readFileSync(full, "utf8")) as JobRecord | null) : null;
            if (record && typeof record.ended === "string") {
              remember(repo, record);
              continue;
            }
            if (kind === "records" ? file.endsWith(".sig") && fs.existsSync(full.slice(0, -4)) : records.get(repo)?.get(job)?.has(file.replace(/\.(tar|log)$/, ""))) continue;
            fs.rmSync(full, { force: true });
          }
        }
      }
    }
  }

  /** The owner's requests in the bucket: requests/<name>.json, {"repository", "job", "ref"?}. */
  async function requests(): Promise<{ repository: string; request: Request }[]> {
    const found: { repository: string; request: Request }[] = [];
    for (const key of await bucket.list("requests/", 100)) {
      const id = REQUEST.exec(key)?.[1];
      const value = json(id ? (await bucket.read(key))?.text : undefined) as { repository?: unknown; job?: unknown; ref?: unknown } | null;
      if (id && value && typeof value.repository === "string" && typeof value.job === "string" && (value.ref === undefined || (typeof value.ref === "string" && /^refs\/[A-Za-z0-9._\-/]+$/.test(value.ref)))) {
        found.push({ repository: value.repository, request: { id, job: value.job, ref: (value.ref as string | undefined) ?? null } });
      } else log(`skipping unreadable request ${key}`);
    }
    return found;
  }

  /** The platforms this site may run now: all of its own, less those a fresh heartbeat elsewhere vouches for. */
  async function platforms(): Promise<Set<Platform>> {
    const mine = new Set(platformsOf(config));
    if (!config.ec2) return mine;
    const beat = await bucket.read(`${config.ec2.vouchedBy}/heartbeat.json`).catch(() => null);
    if (!beat || deps.now() - beat.modified > config.ec2.staleMinutes * 60_000) return mine;
    // Only what that site can serve: a heartbeat claiming more (a stolen certificate's) holds nothing else off.
    const claimed = (json(beat.text) as { platforms?: unknown } | null)?.platforms;
    for (const platform of Array.isArray(claimed) ? claimed : []) if (config.ec2.vouchedPlatforms.includes(platform as Platform)) mine.delete(platform as Platform);
    return mine;
  }

  async function input(repo: Repository, seen: View, due: Due, dir: string, mirror: string, limits: { deadline: number; outputBytes: number }) {
    fs.mkdirSync(path.join(dir, "needs"), { recursive: true });
    await bundle(deps.exec, mirror, due.commit, path.join(dir, "source.bundle"));
    for (const need of due.job.needs) {
      // Its own name, or "<job>@last": that job's last passed outputs from main's history, if any. Another job: its outputs under this key.
      const [job, last] = need.endsWith("@last") ? [need.slice(0, -5), true] : [need, need === due.job.name];
      const key = last ? [...(records.get(repo.name)?.get(job) ?? [])].filter(([, info]) => info.passed && onMain(mirror, info.commit, seen.tableCommit)).sort((a, b) => a[1].ended - b[1].ended).at(-1)?.[0] : due.key;
      if (!key) continue;
      const file = place("outputs", repo.name, job, key, ".tar");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) || (await bucket.download(`${config.site}/outputs/${repo.name}/${job}/${key}.tar`, file))) fs.copyFileSync(file, path.join(dir, "needs", `${need}.tar`));
    }
    // The signer's outcomes (its role alone writes them), for the job the configuration names: report's tripwire reads them.
    if (config.signer?.outcomesTo === due.job.name) await bucket.sync(path.join(dir, "outcomes"), "signer/outcomes/", "down");
    // A secret only for the default branch's verified tip, in a repository whose history is signed.
    const secret = due.job.secret && repo.signers !== null && seen.verified && due.commit === seen.tip ? due.job.secret : null;
    const file = secret ? deps.keys.secrets.get(secret) : undefined;
    if (secret && file) fs.copyFileSync(file, path.join(dir, "secret"));
    const job = { job: due.job.name, repository: repo.name, commit: due.commit, ref: due.ref, base: due.base, key: due.key, vars: repo.vars, deadline: Math.floor(limits.deadline / 1000), outputBytes: limits.outputBytes };
    fs.writeFileSync(path.join(dir, "job.json"), `${JSON.stringify(job)}\n`);
    return secret && file ? secret : null;
  }

  async function start(repo: Repository, seen: View, due: Due, mirror: string, claim: Claim) {
    const id = randomBytes(8).toString("hex");
    const work = path.join(config.stateDir, "runs", id);
    const queued = new Date(deps.now()).toISOString();
    const minutes = Math.min(due.job.minutes, repo.maxMinutes);
    const name = runId(`${repo.name}\0${due.job.name}`, due.key);
    try {
      fs.mkdirSync(path.join(work, "in"), { recursive: true, mode: 0o700 });
      const started = deps.now();
      const run = { id, platform: due.job.platform, size: due.job.size, deadline: started + minutes * 60_000, input: path.join(work, "in"), work, outputBytes: config.outputMiB * 2 ** 20 };
      const secret = await input(repo, seen, due, run.input, mirror, run);
      const returned = await guests.run(run, claim, deps.now);
      failed.delete(name);
      const judged = judge(returned.archive, { timedOut: returned.timedOut, outputs: due.job.outputs });
      const what = { version: 1, site: config.site, repository: repo.name, job: due.job.name, key: due.key, ref: due.ref, commit: due.commit, tree: treeOf(mirror, due.commit) ?? "" } as const;
      const where = { table: seen.tableDigest ?? "", image: returned.image, platform: due.job.platform, secret };
      const ended = { outcome: judged.outcome, exit: judged.exit, detail: judged.detail, queued, started: new Date(started).toISOString(), ended: new Date(deps.now()).toISOString() };
      const record: JobRecord = { ...what, ...where, ...ended, log: judged.log ? digest(judged.log) : null, outputs: judged.archive ? digest(judged.archive) : null };
      // Kept and signed in the run's own folder, and moved to the upload folder only once signed (outputs, then the
      // signature, then the record): nothing is on disk there, or sent, without its signed record; a failure leaves it
      // all in the run's folder, which goes.
      const [staged, keep] = [path.join(work, "record.json"), (ext: string) => place(ext.startsWith(".json") ? "records" : "outputs", repo.name, due.job.name, due.key, ext)];
      if (judged.archive) fs.writeFileSync(path.join(work, "out.tar"), judged.archive);
      if (judged.log) fs.writeFileSync(path.join(work, "out.log"), judged.log);
      fs.writeFileSync(staged, `${JSON.stringify(record, null, 2)}\n`);
      await signRecord(deps.exec, staged, deps.keys.record);
      for (const [from, ext] of [["out.tar", ".tar"], ["out.log", ".log"], ["record.json.sig", ".json.sig"], ["record.json", ".json"]]) {
        fs.mkdirSync(path.dirname(keep(ext!)), { recursive: true });
        if (fs.existsSync(path.join(work, from!))) fs.renameSync(path.join(work, from!), keep(ext!));
      }
      remember(repo.name, record);
      log(`${repo.name} ${due.job.name} ${due.key}: ${record.outcome}${record.detail ? ` (${record.detail})` : ""}`);
      if (judged.outcome === "passed" && judged.archive && readTar(judged.archive)?.files.has("outputs/pin/pin.json") && config.signer?.repository === repo.name && config.signer.job === due.job.name && due.ref === seen.defaultRef) {
        await propose(repo, record, judged.archive);
      }
    } catch (error) {
      const count = (failed.get(name)?.count ?? 0) + 1;
      failed.set(name, { count, until: deps.now() + BACKOFF_MS[Math.min(count, BACKOFF_MS.length) - 1]! });
      log(`${repo.name} ${due.job.name} ${due.key} couldn't run (it's due again later): ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      claim.release();
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Hands the checked proposal (only a run that left a pin, outputs/pin/pin.json, is one) to the signer, which trusts none of it, and starts the signer. */
  async function propose(repo: Repository, record: JobRecord, archive: Buffer) {
    const file = path.join(config.stateDir, "proposal.tar");
    fs.writeFileSync(file, archive);
    await bucket.upload(file, `${config.site}/signer/proposal.tar`);
    await bucket.write(`${config.site}/signer/proposal.json`, `${JSON.stringify({ repository: repo.name, ref: record.ref, commit: record.commit, key: record.key, outputs: record.outputs })}\n`);
    await deps.startSigner();
    log(`proposed ${repo.name}'s checked pin to the signer`);
  }

  async function pass(): Promise<PassResult> {
    const problems: string[] = [];
    const note = (problem: string) => {
      problems.push(problem);
      log(problem);
    };
    // Guests that can't be accounted for (a failed listing or deletion) hold every new start off until they can.
    const failedReap = (error: unknown) => (note(`reaping failed, so no guest starts (nor is vouched for) this pass: ${String(error)}`), false);
    const reaped = await guests.reap(deps.now(), false).then(() => true, failedReap);
    expire();
    const asked = await requests().catch((error: unknown) => (note(`requests can't be read: ${String(error)}`), []));
    const allowed = await platforms();
    let due = 0;
    let started = 0;
    for (const repo of config.repositories) {
      const mirror = path.join(config.stateDir, "mirrors", `${repo.name}.git`);
      await fetchMirror(deps.exec, repo, mirror, deps.keys.fetch.get(repo.name) ?? { key: null, knownHosts: null }).catch((error: unknown) => note(`${repo.name}: ${String(error)}`));
      if (!fs.existsSync(path.join(mirror, "HEAD"))) continue;
      const seen = view(repo, mirror);
      seen.problems.forEach(note);
      if (!seen.table || !seen.tableCommit) continue;
      // Records kept for less than a timer's longest wait would let a timed job run again early: refused.
      const needed = keepNeeded(seen.table, deps.now());
      if (needed > config.keepDays * 86_400_000) {
        note(`${repo.name}: keepDays (${config.keepDays}) is shorter than its timers need (${Number.isFinite(needed) ? `${Math.ceil(needed / 86_400_000)} days` : "a timer can't be bounded"}); none of its jobs run until it isn't`);
        continue;
      }
      const held = records.get(repo.name)!;
      const own = new Set([...running.keys()].filter((id) => id.startsWith(`${repo.name}\0`)).map((id) => id.slice(repo.name.length + 1)));
      const work = dueWork({
        table: seen.table,
        defaultRef: seen.defaultRef,
        tableCommit: seen.tableCommit,
        verifiedTip: seen.verified ? seen.tip : null,
        refs: seen.refs,
        now: deps.now(),
        records: held,
        running: own,
        requests: asked.filter((asking) => asking.repository === repo.name).map((asking) => asking.request),
        platforms: allowed,
        changed: (job, ref, tip) => changedSince(mirror, { tip, ref, defaultRef: seen.defaultRef, defaultTip: seen.tip, recorded: (sha) => Boolean(held.get(job.name)?.has(sha)) }),
      });
      for (const each of work) {
        const name = runId(`${repo.name}\0${each.job.name}`, each.key);
        if ((failed.get(name)?.until ?? 0) > deps.now()) continue;
        due++;
        const claim = reaped ? guests.claim(each.job.platform, each.job.size) : null;
        if (!claim) continue;
        started++;
        running.set(name, start(repo, seen, each, mirror, claim).finally(() => running.delete(name)));
      }
    }
    // The heartbeat, at most every heartbeatMinutes: only after a reap that accounted for every guest, and naming only
    // the platforms with evidence that a guest of them can start (none: no heartbeat).
    if (config.tart && reaped && deps.now() - lastHeartbeat >= config.tart.heartbeatMinutes * 60_000) {
      lastHeartbeat = deps.now();
      const ready = await guests.canStart().catch((error: unknown) => (note(`no heartbeat: ${String(error)}`), []));
      if (ready.length) await bucket.write(`${config.site}/heartbeat.json`, `${JSON.stringify({ site: config.site, platforms: ready, at: new Date(deps.now()).toISOString() })}\n`).catch((error: unknown) => note(`heartbeat failed: ${String(error)}`));
    }
    await upload().catch((error: unknown) => note(`upload failed (kept here, sent next pass): ${String(error)}`));
    return { due, started, running: running.size, problems };
  }

  /** Copies the site's records and outputs to its prefix; what's already there isn't sent again. */
  async function upload() {
    if (fs.existsSync(local)) await bucket.sync(local, `${config.site}/`, "up");
  }

  return {
    load,
    pass,
    upload,
    /** Waits for every run going now to end. */
    drain: () => Promise.all([...running.values()]).then(() => undefined),
    /** At start-up: guests a launcher before this one started can't be recorded now, so they go, and so do their inputs (a secret among them) and scratch space. */
    recover: () => guests.reap(deps.now(), true).then(() => fs.rmSync(path.join(config.stateDir, "runs"), { recursive: true, force: true })),
  };
}
