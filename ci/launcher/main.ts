// The launcher: the one trusted program in CI. It runs no repository code. node ci/launcher/main.ts run --config FILE On the Mac site, a pass every
// pollSeconds, for good. In the cloud, passes while there's work, then it leaves (its own group to 0): at once when its first pass finds nothing,
// after idleMinutes idle, or after maxHours. node ci/launcher/main.ts verify RECORD --signers FILE --site NAME Exit 0 when RECORD.sig is a good
// signature from NAME's key in the allowed-signers FILE, else 1. docs/ci/README.md says how it fits together; docs/ci/site-config.md describes the
// configuration.

import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { awsBucket } from "./bucket.ts";
import { parseConfig, type Config, type Location } from "./config.ts";
import { ec2Guests, parameter, setGroup, sleep } from "./ec2.ts";
import { exec } from "./exec.ts";
import { launcher } from "./launcher.ts";
import { verifyRecord } from "./record.ts";
import { tartGuests } from "./tart.ts";

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

/** A key or secret as a private file: a file location as it is, a parameter written under the state folder. */
async function materialize(config: Config, location: Location, name: string): Promise<string> {
  if ("file" in location) return location.file;
  const dir = path.join(config.stateDir, "keys");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${(await parameter(exec, config.region, location.parameter)).trimEnd()}\n`, { mode: 0o600 });
  return file;
}

async function run(config: Config) {
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const bucket = awsBucket(exec, config);
  const guests = config.tart ? tartGuests(exec, config.tart, config.stateDir) : ec2Guests(exec, config.ec2!, { site: config.site, region: config.region, bucket: config.bucket, store: bucket });
  const keys = {
    record: await materialize(config, config.recordKey, "record-key"),
    fetch: new Map<string, { key: string | null; knownHosts: string | null }>(),
    secrets: new Map<string, string>(),
  };
  for (const repo of config.repositories) {
    keys.fetch.set(repo.name, {
      key: repo.fetchKey && (await materialize(config, repo.fetchKey, `fetch-${repo.name}`)),
      knownHosts: repo.knownHosts && (await materialize(config, repo.knownHosts, `known-hosts-${repo.name}`)),
    });
  }
  for (const [name, location] of Object.entries(config.secrets)) keys.secrets.set(name, await materialize(config, location, `secret-${name}`));
  const ping = config.healthcheck ? fs.readFileSync(await materialize(config, config.healthcheck, "healthcheck"), "utf8").trim() : null;
  const signer = config.signer;
  const ci = launcher({ config, exec, bucket, guests, keys, now: Date.now, log, startSigner: () => (signer ? setGroup(exec, config.region, signer.group, 1) : Promise.resolve()) });

  // The cloud keeps no disk between wakes: its records come back from its prefix.
  if (config.ec2) await bucket.sync(path.join(config.stateDir, "bucket", "records"), `${config.site}/records/`, "down");
  ci.load();
  await ci.recover();

  let stop = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void (stop = true));
  const born = Date.now();
  let busy = born;
  for (let first = true; !stop; first = false) {
    const result = await ci.pass();
    if (ping) await fetch(`${ping}${result.problems.length ? "/fail" : ""}`, { signal: AbortSignal.timeout(10_000) }).catch(() => log("the health check can't be reached"));
    if (config.ec2) {
      const now = Date.now();
      if (result.due || result.running) busy = now;
      const idle = !result.due && !result.running;
      if ((idle && first) || (idle && now - busy >= config.ec2.idleMinutes * 60_000) || now - born >= config.ec2.maxHours * 3_600_000) break;
    }
    await sleep(config.pollSeconds * 1000);
  }
  if (config.ec2) {
    await ci.drain();
    await ci.upload().catch((error: unknown) => log(`last upload failed: ${String(error)}`));
    log("leaving: setting this launcher's group to 0");
    await setGroup(exec, config.region, config.ec2.group, 0);
  }
}

async function main(argv: string[]) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { config: { type: "string" }, signers: { type: "string" }, site: { type: "string" } } });
  const [command, record] = positionals;
  if (command === "run" && values.config) return run(parseConfig(fs.readFileSync(values.config, "utf8")));
  if (command === "verify" && record && values.signers && values.site) {
    const good = await verifyRecord(exec, record, { signers: values.signers, site: values.site });
    console.log(good ? `${record}: signed by ${values.site}` : `${record}: not a good signature from ${values.site}`);
    process.exitCode = good ? 0 : 1;
    return;
  }
  console.error("usage: main.ts run --config FILE | main.ts verify RECORD --signers FILE --site NAME");
  process.exitCode = 2;
}

await main(process.argv.slice(2));
