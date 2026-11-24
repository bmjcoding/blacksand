// Guests on the Mac site: a Tart clone of a base image per job, headless, behind Softnet (globally routable addresses only, so not the host's local or private
// networks), with the input shared read-only, the output on a disk file of a fixed size, killed at its deadline and deleted. Slots cap CPU and memory
// so the service VM is never starved, at most two macOS guests run at once (Apple's licence), and none starts below the disk floor. Each base image
// is checked against its configured digest before a guest is cloned from it. A guest's name carries its deadline, so any launcher can reap it.

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Tart } from "./config.ts";
import { ok, type Exec } from "./exec.ts";
import type { Guests } from "./guests.ts";
import type { Platform } from "./table.ts";

const MACOS_AT_ONCE = 2;
const NAME = /^ci-(\d{10})-[0-9a-f]{16}$/;
/** Starts that failed in a row before this site stops vouching for its platforms. */
const FAILURES = 3;
/** A guest still running this long after `tart run` has started: the host can start one. */
const STARTED_MS = 20_000;
const FILES = ["config.json", "disk.img", "nvram.bin"];
// Softnet lets a guest reach the host's own address on the vmnet bridge unless told not to: blocked, but for DNS to the
// resolver vmnet runs there (DHCP is answered before these rules). Public addresses stay open, as the decision accepts.
const SOFTNET = ["--net-softnet", "--net-softnet-block=@host", "--net-softnet-allow=out proto udp @host port 53,out proto tcp @host port 53"];

/** A Tart VM folder's digest: the SHA-256 of `shasum -a 256 config.json disk.img nvram.bin`'s output (ci/images/*.sh prints the same). */
export async function imageDigest(dir: string): Promise<string> {
  let lines = "";
  for (const file of FILES.filter((name) => fs.existsSync(path.join(dir, name)))) {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(path.join(dir, file))) hash.update(chunk as Buffer);
    lines += `${hash.digest("hex")}  ${file}\n`;
  }
  return `sha256:${createHash("sha256").update(lines).digest("hex")}`;
}

export function tartGuests(exec: Exec, tart: Tart, stateDir: string, home = process.env.TART_HOME ?? path.join(os.homedir(), ".tart")): Guests {
  const busy = new Set<number>();
  const macos = { running: 0 };
  const live = new Map<string, { platform: string; since: number }>();
  const known = new Map<string, string>();
  let failures = 0;
  const free = (size: string) => tart.slots.findIndex((slot, i) => !busy.has(i) && slot.sizes.includes(size as never));
  const roomy = () => {
    const { bavail, bsize } = fs.statfsSync(stateDir);
    return bavail * bsize >= tart.minFreeGiB * 2 ** 30;
  };
  const stopAndDelete = async (name: string) => {
    await exec("tart", ["stop", name, "--timeout", "0"], { timeoutMs: 60_000 });
    return (await exec("tart", ["delete", name], { timeoutMs: 120_000 })).status === 0;
  };
  /** The base image for `platform`, refused unless its bytes are the configured digest (hashed again only when its files change). */
  const image = async (platform: string) => {
    const base = tart.images[platform];
    if (!base) throw new Error(`no image for ${platform}`);
    const dir = path.join(home, "vms", base.name);
    const stamp = FILES.map((file) => fs.statSync(path.join(dir, file), { throwIfNoEntry: false })).map((s) => (s ? `${s.ino}:${s.size}:${s.mtimeMs}` : "-")).join(",");
    if (!known.has(stamp)) known.set(stamp, await imageDigest(dir));
    if (known.get(stamp) !== base.digest) throw new Error(`base image ${base.name} isn't the configured ${base.digest} (it's ${known.get(stamp)})`);
    return base;
  };
  const claimMacos = (platform: string) => platform !== "macos-arm64" || (macos.running < MACOS_AT_ONCE && Boolean(++macos.running));
  // Guests whose deletion failed: until it succeeds (reap retries it), nothing new starts and nothing is vouched for.
  const stuck = new Set<string>();
  const remove = async (name: string) => void ((await stopAndDelete(name)) ? stuck.delete(name) : stuck.add(name));
  const named = (deadline: number) => `ci-${Math.floor(deadline / 1000)}-${randomBytes(8).toString("hex")}`;
  /** Clones and sizes a guest of `platform` for the slot `claim` holds, from its checked image. */
  const prepare = async (platform: string, name: string, slot: number) => {
    const base = await image(platform);
    ok("tart clone", await exec("tart", ["clone", base.name, name], { timeoutMs: 600_000 }));
    const { cpu, memoryMiB } = tart.slots[slot]!;
    ok("tart set", await exec("tart", ["set", name, "--cpu", String(cpu), "--memory", String(memoryMiB)], { timeoutMs: 60_000 }));
    return base;
  };
  const guests: Guests = {
    claim(platform, size) {
      const slot = free(size);
      if (stuck.size || !(platform in tart.images) || slot < 0 || !roomy() || !claimMacos(platform)) return null;
      busy.add(slot);
      let held = true;
      return { slot, release: () => void (held && ((held = false), busy.delete(slot), platform === "macos-arm64" && macos.running--)) };
    },
    async run(run, claim, now) {
      const name = `ci-${Math.floor(run.deadline / 1000)}-${run.id}`;
      const disk = path.join(run.work, "out.img");
      try {
        // A disk file of a fixed size is the output cap: the guest writes its archive onto it.
        fs.writeFileSync(disk, "");
        fs.truncateSync(disk, Math.ceil((run.outputBytes + (1 << 20)) / 512) * 512);
        const base = await prepare(run.platform, name, claim.slot);
        live.set(run.id, { platform: run.platform, since: Date.now() });
        const ran = await exec("tart", ["run", name, "--no-graphics", ...SOFTNET, `--dir=ci-in:${run.input}:ro`, `--disk=${disk}`], { timeoutMs: Math.max(1, run.deadline - now()) });
        const timedOut = ran.timedOut === true;
        if (ran.status !== 0 && !timedOut) throw new Error(`tart run failed (${ran.status ?? "killed"}): ${ran.stderr.trim().slice(0, 1000)}`);
        failures = 0;
        return { archive: timedOut ? null : fs.readFileSync(disk), timedOut, image: `${base.name}@${base.digest}` };
      } catch (error) {
        failures++;
        throw error;
      } finally {
        live.delete(run.id);
        await remove(name);
      }
    },
    async reap(now, all) {
      for (const name of [...stuck]) await remove(name);
      const listed = await exec("tart", ["list", "--format", "json"], { timeoutMs: 60_000 });
      if (listed.status !== 0) throw new Error(`tart list failed, so its guests can't be accounted for: ${listed.stderr.trim()}`);
      for (const vm of JSON.parse(listed.stdout || "[]") as { Name?: unknown }[]) {
        const match = NAME.exec(String(vm.Name ?? ""));
        if (match && (all || Number(match[1]) * 1000 < now)) await remove(String(vm.Name));
      }
      if (stuck.size) throw new Error(`guests couldn't be deleted: ${[...stuck].join(", ")}`);
    },
    // A platform is vouched for on evidence that a guest of it can start now, Softnet and all: one of its guests has been
    // running STARTED_MS, or a probe does. A probe is a guest like a job's (a claimed slot and its limits, a name the
    // reaper knows) that has to be still running when its time is up: an early exit or signal is no evidence.
    async canStart() {
      if (failures >= FAILURES || stuck.size || !roomy()) return [];
      const ready: Platform[] = [];
      for (const platform of Object.keys(tart.images) as Platform[]) {
        if ([...live.values()].some((run) => run.platform === platform && run.since <= Date.now() - STARTED_MS)) {
          ready.push(platform);
          continue;
        }
        const claim = guests.claim(platform, "small") ?? guests.claim(platform, "large");
        if (!claim) continue;
        const name = named(Date.now() + STARTED_MS + 60_000);
        try {
          await prepare(platform, name, claim.slot);
          if ((await exec("tart", ["run", name, "--no-graphics", ...SOFTNET], { timeoutMs: STARTED_MS })).timedOut === true) ready.push(platform);
        } catch {
          // Not ready: what failed is in the next job's error, if it fails the same way.
        } finally {
          await remove(name);
          claim.release();
        }
      }
      // A probe that couldn't be deleted is no evidence: it holds the slot and the heartbeat off until a reap deletes it.
      if (stuck.size) throw new Error(`probe guests couldn't be deleted: ${[...stuck].join(", ")}`);
      return ready;
    },
  };
  return guests;
}
