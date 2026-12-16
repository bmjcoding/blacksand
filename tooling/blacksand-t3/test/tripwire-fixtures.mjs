// Shared by the tripwire tests: local receivers that count what reaches them, and
// node processes run with lib/files/tripwire.cjs preloaded as the smoke test does.
import { spawn } from "node:child_process";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

export const TRIPWIRE = fs.realpathSync(new URL("../lib/files/tripwire.cjs", import.meta.url));
export const CURL = ["/usr/bin/curl", "/opt/homebrew/bin/curl", "/usr/local/bin/curl"].find((file) => fs.existsSync(file));

/** A DNS server that answers NXDOMAIN and an HTTP receiver, recording what reaches them. */
export async function receivers() {
  const seen = { dns: [], http: [] };
  const dns = dgram.createSocket("udp4");
  dns.on("message", (message, remote) => {
    seen.dns.push(message.subarray(12).toString("latin1"));
    const answer = Buffer.from(message);
    answer[2] = 0x81;
    answer[3] = 0x83;
    dns.send(answer, remote.port, remote.address);
  });
  const web = http.createServer((req, res) => {
    seen.http.push(req.url);
    res.end("ok");
  });
  await new Promise((resolve) => dns.bind(0, "127.0.0.1", resolve));
  await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
  return {
    seen,
    dnsPort: dns.address().port,
    url: (name) => `http://127.0.0.1:${web.address().port}/${name}`,
    close: () => Promise.all([new Promise((r) => dns.close(r)), new Promise((r) => web.close(r))]),
  };
}

export const scratch = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `t3b-tripwire-${name}-`));

/**
 * Runs `code` in a node with the tripwire in NODE_OPTIONS (or, with `cli`, on the
 * command line only), in `cwd`; resolves the attempts it logged.
 */
export async function tripped(code, { cli = false, cwd = scratch("run"), home = cwd, PATH = process.env.PATH } = {}) {
  const logDir = scratch("log");
  const log = path.join(logDir, "tripwire.jsonl");
  const child = spawn(process.execPath, [...(cli ? ["--require", TRIPWIRE] : []), "-e", code], {
    cwd,
    env: { PATH, HOME: home, ...(cli ? {} : { NODE_OPTIONS: `--require ${JSON.stringify(TRIPWIRE)}` }), BLACKSAND_T3_TRIPWIRE_LOG: log },
    stdio: "ignore",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
  const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  fs.rmSync(logDir, { recursive: true, force: true });
  return attempts;
}

/**
 * Runs a map of `{ name: asyncBodyCode }` sequentially in one node process under the tripwire,
 * returning `{ name: attempts[] }` sliced from the shared log per case. Each case runs for real
 * against the same preloaded tripwire without paying a Node startup per case.
 */
export async function trippedBatch(cases, { cli = false, cwd = scratch("run"), home = cwd, PATH = process.env.PATH } = {}) {
  const entries = Object.entries(cases);
  const logDir = scratch("log");
  const log = path.join(logDir, "tripwire.jsonl");
  const rangesFile = path.join(logDir, "ranges.json");
  const runner = [
    `const __fs = require("node:fs");`,
    `const __log = ${JSON.stringify(log)};`,
    `const __rangesFile = ${JSON.stringify(rangesFile)};`,
    `const __count = () => (__fs.existsSync(__log) ? __fs.readFileSync(__log, "utf8").trim().split("\\n").filter(Boolean).length : 0);`,
    `const __cases = [${entries.map(([name, code]) => `[${JSON.stringify(name)}, async () => {\n${code}\n}]`).join(",\n")}];`,
    `(async () => {`,
    `  const __ranges = [];`,
    `  for (const [__name, __fn] of __cases) {`,
    `    const __start = __count();`,
    `    await __fn();`,
    `    __ranges.push([__name, __start, __count()]);`,
    `  }`,
    `  __fs.writeFileSync(__rangesFile, JSON.stringify(__ranges));`,
    `  process.exit(0);`,
    `})().catch((e) => { console.error(e); process.exit(1); });`,
  ].join("\n");
  try {
    const child = spawn(process.execPath, [...(cli ? ["--require", TRIPWIRE] : []), "-e", runner], {
      cwd,
      env: { PATH, HOME: home, ...(cli ? {} : { NODE_OPTIONS: `--require ${JSON.stringify(TRIPWIRE)}` }), BLACKSAND_T3_TRIPWIRE_LOG: log },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    if (code !== 0 || !fs.existsSync(rangesFile)) throw new Error(`trippedBatch failed (exit ${code}): ${stderr}`);
    const ranges = JSON.parse(fs.readFileSync(rangesFile, "utf8"));
    if (!Array.isArray(ranges) || ranges.length !== entries.length) {
      throw new Error(`trippedBatch range count mismatch: expected ${entries.length}, got ${ranges?.length}`);
    }
    let expectedStart = 0;
    for (let i = 0; i < entries.length; i++) {
      const [name, start, end] = ranges[i];
      if (name !== entries[i][0] || start !== expectedStart || end < start) {
        throw new Error(`trippedBatch non-contiguous range for ${name}: expected start ${expectedStart}, got [${start}, ${end}]`);
      }
      expectedStart = end;
    }
    if (expectedStart !== attempts.length) {
      throw new Error(`trippedBatch coverage mismatch: ranges ended at ${expectedStart}, log has ${attempts.length} entries`);
    }
    return Object.fromEntries(ranges.map(([name, start, end]) => [name, attempts.slice(start, end)]));
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

/** A preload that asks the local DNS server for `name` as soon as it's loaded. */
export function earlyPreload(dnsPort, name) {
  const file = path.join(scratch("pre"), "early.cjs");
  fs.writeFileSync(file, `const r = new (require("node:dns").promises.Resolver)(); r.setServers(["127.0.0.1:${dnsPort}"]); r.resolve4(${JSON.stringify(name)}).catch(() => {});\n`);
  return file;
}
