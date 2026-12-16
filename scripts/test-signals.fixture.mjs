// A test file for test-signals.deep.test.ts to run through scripts/test.ts runTests: it starts a server that ignores SIGTERM,
// records its PID, its own and the TMPDIR it was given in $PROBE_OUT, and then waits to be stopped.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { test } from "node:test";

test("a server that ignores SIGTERM, left running", async () => {
  const server = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); fs.writeFileSync(process.argv[1], "up"); setInterval(() => {}, 1000)', `${process.env.PROBE_OUT}.up`], { stdio: "ignore" });
  fs.writeFileSync(`${process.env.PROBE_OUT}.pids`, JSON.stringify({ pids: [process.pid, server.pid], tmp: os.tmpdir() }));
  await new Promise(() => {});
});
