// Guests in the cloud: one EC2 instance per job from the launch templates the configuration names, one per zone,
// tried in turn (no inbound rule, terminated on shutdown), tagged with its deadline. Its role reaches only "<site>/guests/<role id>:<instance
// id>/", its own aws:userid, where its input and output go. Two reapers: a root timer in the guest powers it off at
// the deadline (ci/guest/start.sh), and the launcher terminates any guest past its deadline tag.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Bucket } from "./bucket.ts";
import type { Ec2 } from "./config.ts";
import { ok, type Exec } from "./exec.ts";
import type { Guests } from "./guests.ts";

const POLL_MS = 20_000;
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function awsEnv(region: string): NodeJS.ProcessEnv {
  return { ...process.env, AWS_REGION: region, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" };
}

/** Sets the Auto Scaling group `name` to `size` machines: how a launcher leaves, and how the signer is started. */
export async function setGroup(exec: Exec, region: string, name: string, size: number): Promise<void> {
  ok(`setting ${name} to ${size}`, await exec("aws", ["autoscaling", "set-desired-capacity", "--auto-scaling-group-name", name, "--desired-capacity", String(size)], { env: awsEnv(region), timeoutMs: 60_000 }));
}

/** A parameter's value (decrypted), for a key or secret the configuration places in Parameter Store. */
export async function parameter(exec: Exec, region: string, name: string): Promise<string> {
  return ok(`reading parameter ${name}`, await exec("aws", ["ssm", "get-parameter", "--name", name, "--with-decryption", "--query", "Parameter.Value", "--output", "text"], { env: awsEnv(region), timeoutMs: 60_000 }));
}

export function ec2Guests(exec: Exec, ec2: Ec2, { site, region, bucket, store, wait = sleep }: { site: string; region: string; bucket: string; store: Bucket; wait?: (ms: number) => Promise<void> }): Guests {
  const env = awsEnv(region);
  const aws = (args: string[]) => exec("aws", ["ec2", ...args, "--output", "json"], { env, timeoutMs: 120_000 });
  const running = { count: 0 };
  const mine = new Set<string>();
  // Instances whose termination failed: until it succeeds (reap retries it), nothing new starts.
  const stuck = new Set<string>();
  const state = async (id: string) => {
    const ran = await aws(["describe-instances", "--instance-ids", id, "--query", "Reservations[0].Instances[0].State.Name"]);
    return ran.status === 0 ? String(JSON.parse(ran.stdout || "null")) : "unknown";
  };
  const terminate = (ids: string[]) => (ids.length ? aws(["terminate-instances", "--instance-ids", ...ids]) : null);
  return {
    claim(platform, size) {
      if (stuck.size || running.count >= ec2.maxGuests || !ec2.templates[platform]?.[size]?.length) return null;
      running.count++;
      let held = true;
      return { slot: 0, release: () => void (held && ((held = false), running.count--)) };
    },
    async run(run, _claim, now) {
      const templates = ec2.templates[run.platform]?.[run.size] ?? [];
      if (!templates.length) throw new Error(`no launch template for ${run.platform} ${run.size}`);
      let instance: string | null = null;
      let prefix = "";
      try {
        const data = path.join(run.work, "user-data.json");
        fs.writeFileSync(data, JSON.stringify({ bucket, region, site, deadline: Math.floor(run.deadline / 1000), outputBytes: run.outputBytes }));
        const tags = [{ ResourceType: "instance", Tags: [{ Key: "ci:deadline", Value: String(Math.floor(run.deadline / 1000)) }, { Key: "ci:site", Value: site }, { Key: "ci:run", Value: run.id }] }];
        const launch = (template: string) => aws(["run-instances", "--launch-template", `LaunchTemplateName=${template}`, "--count", "1", "--user-data", `file://${data}`, "--tag-specifications", JSON.stringify(tags), "--query", "Instances[0].[InstanceId,ImageId]"]);
        // The next zone only when EC2 lacked capacity (nothing launched); a timeout or other failure may have launched one.
        let ran = await launch(templates[0]!);
        for (const next of templates.slice(1)) if (ran.status !== 0 && !ran.timedOut && /InsufficientInstanceCapacity/.test(ran.stderr)) ran = await launch(next);
        const started = JSON.parse(ok("run-instances", ran)) as unknown;
        const [id, image] = Array.isArray(started) ? started.map(String) : [];
        if (!id || !/^i-[0-9a-f]{8,17}$/.test(id)) throw new Error("run-instances returned no instance");
        instance = id;
        mine.add(id);
        prefix = `${site}/guests/${ec2.guestRoleId}:${id}/`;
        await store.sync(run.input, `${prefix}in/`, "up");
        // The guest starts the job only after this, so it never reads a half-written input.
        await store.write(`${prefix}in.ready`, "");
        let timedOut = false;
        for (;;) {
          if (["shutting-down", "terminated", "stopped"].includes(await state(id))) break;
          if (now() >= run.deadline) {
            timedOut = true;
            break;
          }
          await wait(Math.min(POLL_MS, Math.max(1, run.deadline - now())));
        }
        const out = `${prefix}out.tar`;
        const size = timedOut ? null : await store.size(out);
        const file = path.join(run.work, "out.tar");
        const archive = size !== null && size <= run.outputBytes + (1 << 20) && (await store.download(out, file)) ? fs.readFileSync(file) : null;
        return { archive, timedOut, image: image ?? "unknown" };
      } finally {
        if (instance && (await terminate([instance]))?.status !== 0) stuck.add(instance);
        if (instance) mine.delete(instance);
        // The input holds the job's secret when it had one: gone with the guest.
        if (prefix) for (const key of await store.list(prefix, 1000).catch(() => [])) await store.remove(key).catch(() => {});
      }
    },
    async reap(now, all) {
      const ran = await aws(["describe-instances", "--filters", `Name=tag:ci:site,Values=${site}`, "Name=instance-state-name,Values=pending,running,stopping,stopped", "--query", "Reservations[].Instances[].[InstanceId,Tags[?Key=='ci:deadline']|[0].Value]"]);
      for (const id of [...stuck]) if ((await terminate([id]))?.status === 0) stuck.delete(id);
      if (stuck.size) throw new Error(`terminating ${[...stuck].join(", ")} failed`);
      if (ran.status !== 0) throw new Error(`describe-instances failed, so this site's guests can't be accounted for: ${ran.stderr.trim()}`);
      const listed = (JSON.parse(ran.stdout || "[]") as unknown[]).filter((row): row is [string, string] => Array.isArray(row) && typeof row[0] === "string");
      const late = listed.filter((row) => all || Number(row[1]) * 1000 < now).map(([id]) => id);
      if (late.length && (await terminate(late))?.status !== 0) throw new Error(`terminating ${late.join(", ")} failed`);
      // What a guest no longer alive left under its prefix (its input held its secret) goes too, whichever launcher started it.
      const alive = new Set([...listed.map(([id]) => id).filter((id) => !late.includes(id)), ...mine]);
      for (const key of await store.list(`${site}/guests/`, 1000)) if (!alive.has(/^[^/]+\/guests\/[^/:]+:([^/]+)\//.exec(key)?.[1] ?? "")) await store.remove(key);
    },
    canStart: async () => [],
  };
}
