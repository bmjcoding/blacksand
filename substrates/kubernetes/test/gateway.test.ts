// The runner's control client on its own: the settings it refuses, the
// runner-only files it reads, how it pages a receipt (to the run's last line,
// refusing pages that don't advance or change receipt), how it checks one
// (identity, pins, count, digest, order, matched attempts), and the renewal
// loop's schedule (240 s, no PUT at the deadline, its end reported on a
// refusal or the deadline), and the summary by persisted operation kind.
// Breaks if any of these accepts what the spec refuses.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { controlClient, GatewayError, readPrivate, receiptLines, receiptProblems, renewLoop, settingsProblems, summarize, type ControlClient, type GatewayReceipt } from "../src/gateway.ts";
import { sha256 } from "../src/policy.ts";
import { BEARER, fakeGateway, GATEWAY_IMAGE, POLICY_SHA256 } from "./fixtures/fake-gateway.ts";
import { certificate } from "./fixtures/service-resource.ts";
import * as https from "node:https";
import { execFileSync } from "node:child_process";

const ISS = "lab";
const RUN = "lab-1793500000.abcdef0123456789";
const SESSION = "lab-sabcdef";
const line = (seq: number, fields: Record<string, unknown>) => JSON.stringify({ v: 1, seq, t: "2026-11-01T00:00:00.000Z", prev: "0".repeat(64), iss: ISS, run: RUN, session: SESSION, ...fields });
const LINES = [
  line(3, { kind: "control", event: "admit" }),
  line(5, { kind: "call", event: "accept", id: "a1", opKind: "model", operation: "messages", model: "m" }),
  line(6, { kind: "deny", event: "deny", reason: "unsupported-beta" }),
  line(9, { kind: "call", event: "end", id: "a1", result: "ok", status: 200, returned_model: "m-1" }),
  line(10, { kind: "call", event: "accept", id: "t1", opKind: "tunnel", operation: "connect", host: "example.com", port: 443 }),
  line(11, { kind: "call", event: "end", id: "t1", result: "ok" }),
  line(12, { kind: "call", event: "accept", id: "i1", opKind: "intranet", endpoint: "wiki", operation: "page.get" }),
  line(13, { kind: "call", event: "end", id: "i1", result: "error", status: 403 }),
  line(14, { kind: "control", event: "closing" }),
  line(15, { kind: "control", event: "end" }),
];
const receiptOf = (lines: string[]): GatewayReceipt => ({
  schema: "blacksand.gateway-receipt/1", issuer: ISS, run: RUN, session: SESSION, imageDigest: `sha256:${"a".repeat(64)}`, policySha256: POLICY_SHA256,
  firstSeq: 3, lastSeq: 15, rows: lines.length, digest: sha256(lines.map((l) => `${l}\n`).join("")), headAtEnd: "e".repeat(64),
});
const EXPECT = { issuer: ISS, run: RUN, session: SESSION, imageDigest: `sha256:${"a".repeat(64)}`, policySha256: POLICY_SHA256 };

test("a whole receipt verifies; its lines summarize into model calls, tunnels, intranet calls and refusals", () => {
  assert.deepEqual(receiptProblems(receiptOf(LINES), LINES, EXPECT), []);
  assert.deepEqual(summarize(LINES), {
    model_calls: [{ operation: "messages", model: "m", result: "ok", status: 200, returned_model: "m-1" }],
    tunnels: [{ host: "example.com", port: 443, result: "ok" }],
    intranet_calls: [{ endpoint: "wiki", operation: "page.get", result: "error", status: 403 }],
    tool_calls: [],
    other_calls: [],
    denied: { "unsupported-beta": 1 },
  });
});

// Item 25: the runner counted every call that wasn't a tunnel or intranet call as a model inference, so a tool call, a quota
// read or a side operation showed up as a model call. It now switches on the operation kind each accept line persists. Breaks
// if model_calls holds anything but `opKind: "model"`, or if an accept with no known kind is guessed into a category.
test("a receipt's calls are classified by the persisted operation kind: model counts are inference only", () => {
  const lines = [
    line(3, { kind: "control", event: "admit" }),
    line(4, { kind: "call", event: "accept", id: "m1", opKind: "mcp", operation: "mcp.tools/call", tool: "read_document" }),
    line(5, { kind: "call", event: "end", id: "m1", result: "ok", status: 200 }),
    line(6, { kind: "call", event: "accept", id: "u1", opKind: "usage", operation: "anthropic-usage", model: "m" }),
    line(7, { kind: "call", event: "end", id: "u1", result: "ok", status: 200 }),
    line(8, { kind: "call", event: "accept", id: "s1", opKind: "side", operation: "anthropic-count" }),
    line(9, { kind: "call", event: "end", id: "s1", result: "error", status: 500 }),
    line(10, { kind: "call", event: "accept", id: "x1", operation: "messages", model: "m" }),
    line(11, { kind: "call", event: "end", id: "x1", result: "ok", status: 200 }),
    line(12, { kind: "call", event: "accept", id: "a1", opKind: "model", operation: "messages", model: "m" }),
    line(13, { kind: "call", event: "end", id: "a1", result: "ok", status: 200, returned_model: "m-1" }),
    line(14, { kind: "control", event: "end" }),
  ];
  const summary = summarize(lines);
  assert.deepEqual(summary.model_calls, [{ operation: "messages", model: "m", result: "ok", status: 200, returned_model: "m-1" }]);
  assert.deepEqual(summary.tool_calls, [{ operation: "mcp.tools/call", tool: "read_document", result: "ok", status: 200 }]);
  assert.deepEqual(summary.other_calls, [
    { kind: "usage", operation: "anthropic-usage", result: "ok", status: 200 },
    { kind: "side", operation: "anthropic-count", result: "error", status: 500 },
    { kind: null, operation: "messages", result: "ok", status: 200 },
  ], "an accept without a kind is never a model call");
  assert.deepEqual([summary.tunnels, summary.intranet_calls], [[], []]);
});

// Item 6: receipts are the gateway's query projection, so a line carrying a private admission digest (keyHash, subject,
// payload) isn't what the gateway exports. The digest is still checked over the lines exactly as they came. Breaks if a
// receipt with a private field passes, or if the check reserializes the lines before hashing.
test("a receipt line carrying a private admission field is refused; the digest is over the exported lines as given", () => {
  for (const field of ["keyHash", "subject", "payload"]) {
    const lines = LINES.map((l, i) => (i === 0 ? line(3, { kind: "control", event: "admit", [field]: "f".repeat(64) }) : l));
    assert.match(receiptProblems(receiptOf(lines), lines, EXPECT).join("; "), new RegExp(`line 1 carries the private field ${field}`), field);
  }
  // The same object with its keys in another order is another export: its bytes don't hash to the digest.
  const reordered = LINES.map((l, i) => (i === 1 ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(l) as object).reverse())) : l));
  assert.match(receiptProblems(receiptOf(LINES), reordered, EXPECT).join("; "), /don't hash/);
});

test("a receipt that isn't the run's, isn't whole, or isn't in order is refused, saying why", () => {
  const swap = (i: number, text: string) => LINES.map((l, j) => (j === i ? text : l));
  const cases: [GatewayReceipt, string[], RegExp][] = [
    [{ ...receiptOf(LINES), schema: "blacksand.gateway-receipt/2" as never }, LINES, /schema/],
    [{ ...receiptOf(LINES), session: "lab-sother" }, LINES, /another issuer, run or session/],
    [{ ...receiptOf(LINES), imageDigest: `sha256:${"9".repeat(64)}` }, LINES, /another gateway image/],
    [{ ...receiptOf(LINES), policySha256: "9".repeat(64) }, LINES, /another policy/],
    [receiptOf(LINES), LINES.slice(0, -1), /counts 10 lines, 9 came back/],
    [receiptOf(LINES), swap(2, line(6, { kind: "deny", event: "deny", reason: "other" })), /don't hash/],
    [receiptOf(swap(2, line(4, { kind: "deny", event: "deny", reason: "x" }).replace(`"run":"${RUN}"`, '"run":"lab-2.ab"'))), swap(2, line(4, { kind: "deny", event: "deny", reason: "x" }).replace(`"run":"${RUN}"`, '"run":"lab-2.ab"')), /line 3 is another run's/],
    [receiptOf(swap(2, line(4, { kind: "deny", event: "deny" }))), swap(2, line(4, { kind: "deny", event: "deny" })), /sequence 4 doesn't follow 5/],
    [receiptOf(swap(3, line(9, { kind: "call", event: "end", id: "zz" }))), swap(3, line(9, { kind: "call", event: "end", id: "zz" })), /zz ends without its accept.*|a1 was accepted and never ended/],
    [receiptOf(swap(0, line(3, { kind: "control", event: "renew" }))), swap(0, line(3, { kind: "control", event: "renew" })), /don't open with its admission/],
    [receiptOf(swap(9, line(15, { kind: "control", event: "closing" }))), swap(9, line(15, { kind: "control", event: "closing" })), /don't close with its end/],
    [receiptOf(swap(4, line(10, { kind: "nonsense", event: "x" }))), swap(4, line(10, { kind: "nonsense", event: "x" })), /isn't a record line/],
    [receiptOf(swap(4, "not json")), swap(4, "not json"), /isn't one JSON object/],
    [{ ...receiptOf(LINES), lastSeq: 16 }, LINES, /last line isn't the receipt's last/],
  ];
  for (const [receipt, lines, problem] of cases) assert.match(receiptProblems(receipt, lines, EXPECT).join("; "), problem, problem.source);
});

test("pages are followed to the run's last line, by exclusive `after`; a page that doesn't advance or changes receipt is refused", async () => {
  const receipt = receiptOf(LINES);
  const pager = (size: number, tamper: (page: number, body: Record<string, any>) => void = () => {}): { client: ControlClient; paths: string[] } => {
    const paths: string[] = [];
    let page = 0;
    return {
      paths,
      client: async (_method, target) => {
        paths.push(target);
        const after = Number(/after=(\d+)/.exec(target)?.[1]);
        const lines = LINES.filter((l) => (JSON.parse(l) as { seq: number }).seq > after).slice(0, size);
        const body: Record<string, any> = { receipt: { ...receipt }, lines, next: lines.length ? (JSON.parse(lines.at(-1) ?? "{}") as { seq: number }).seq : 15, through: 15 };
        tamper(page++, body);
        return { status: 200, refusal: null, body };
      },
    };
  };
  const three = pager(3);
  assert.deepEqual((await receiptLines(three.client, RUN)).lines, LINES);
  assert.deepEqual(three.paths.map((p) => /after=(\d+)/.exec(p)?.[1]), ["0", "6", "11", "14"]);
  await assert.rejects(receiptLines(pager(3, (n, b) => void (n === 1 && (b.next = 6))).client, RUN), /don't advance/);
  await assert.rejects(receiptLines(pager(3, (n, b) => void (n === 1 && (b.receipt.rows = 99))).client, RUN), /changed between pages/);
  await assert.rejects(receiptLines(pager(3, (_n, b) => void delete b.next).client, RUN), /no continuation/);
  // An empty page at the frozen end finishes, whatever the receipt's last sequence says.
  const empty = pager(3, (n, b) => void (n === 0 && ((b.lines = []), (b.next = 15))));
  assert.deepEqual((await receiptLines(empty.client, RUN)).lines, []);
  await assert.rejects(receiptLines(async () => ({ status: 404, refusal: "not_found", body: {} }), RUN), (e: unknown) => e instanceof GatewayError && e.refusal === "not_found");
});

test("the runner's settings are inputs, checked: IDs, absolute files, the control address, the name, the floor's ports, the pins", async () => {
  const { settings } = await fakeGateway();
  assert.deepEqual(settingsProblems(settings), []);
  assert.deepEqual(settingsProblems({ ...settings, control: "pod" }), []);
  const bad: [Partial<typeof settings>, RegExp][] = [
    [{ issuer: "bad issuer" }, /issuer/],
    [{ prefix: "" }, /prefix/],
    [{ signingKeyFile: "key.pem" }, /signing key file/],
    // A fixed address goes stale when the gateway Pod is replaced (k3s run F3): only the checked Pod's, or a Mac's socket.
    [{ control: "https://203.0.113.7:9443" }, /control address isn't pod or unix/],
    [{ control: "http://gateway.example:9443" }, /control address/],
    [{ control: "Pod" }, /control address/],
    [{ control: "unix:relative.sock" }, /control address/],
    [{ name: "Gateway" }, /gateway name/],
    [{ ports: { data: 8443, connect: 3128, control: 9443 } }, /floor's, 8080 and 3128/],
    [{ ports: { data: 8080, connect: 3129, control: 9443 } }, /floor's/],
    [{ ports: { data: 8080, connect: 3128, control: 8080 } }, /outside both floor ports/],
    [{ ports: { data: 8080, connect: 3128, control: 70000 } }, /1-65535/],
    [{ image: GATEWAY_IMAGE.replace(/@sha256:.*$/, ":latest") }, /pinned/],
    [{ policySha256: "B".repeat(64) }, /policy digest/],
  ];
  for (const [change, problem] of bad) assert.match(settingsProblems({ ...settings, ...change }).join("; "), problem, JSON.stringify(change));
});

test("a runner-only file must be a regular file nobody else can read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-private-"));
  const file = path.join(dir, "bearer");
  fs.writeFileSync(file, "x", { mode: 0o600 });
  assert.equal(readPrivate(file, "control bearer").toString(), "x");
  for (const mode of [0o640, 0o604, 0o660]) {
    fs.chmodSync(file, mode);
    assert.throws(() => readPrivate(file, "control bearer"), /readable by others: chmod 600/, mode.toString(8));
  }
  assert.throws(() => readPrivate(dir, "control bearer"), /isn't a regular file/);
});

// Item 31: a terminal renewal failure only stopped the timer, and a final timer renewed at the deadline itself. The loop now
// reads the clock before every PUT (none at or past the deadline, the run_unknown retry included) and reports its end once,
// on a refusal, a failed check or the deadline, so the runner stops the run's work. Breaks if a PUT is sent at the deadline,
// if a refusal or the deadline goes unreported, or if a normal stop reports an end.
test("renewal runs every 240 s, retries run_unknown at once, never PUTs at the deadline, and reports a refusal or the deadline once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const puts: string[] = [];
  const ends: string[] = [];
  const answers: (Error | null)[] = [null, new GatewayError(401, "run_unknown", "run_unknown"), null, null];
  const loop = renewLoop({
    deadlineMs: 600_000,
    now: () => now,
    put: async () => {
      puts.push(`put@${now}`);
      const answer = answers.shift() ?? null;
      if (answer) throw answer;
    },
    onEnd: (reason) => ends.push(reason),
  });
  now = 240_000;
  t.mock.timers.tick(240_000);
  await flush();
  assert.deepEqual(puts, ["put@240000"]);
  now = 480_000;
  t.mock.timers.tick(240_000);
  await flush();
  assert.deepEqual(puts, ["put@240000", "put@480000", "put@480000"], "a run_unknown is answered at once with a full PUT");
  // 120 s left: the timer fires at the deadline, and no PUT goes; the end is reported, once.
  now = 600_000;
  t.mock.timers.tick(120_000);
  await flush();
  t.mock.timers.tick(240_000);
  await flush();
  assert.equal(puts.length, 3, "no PUT at the deadline");
  assert.equal(loop.renewals, 2);
  assert.deepEqual(ends, ["the run reached its deadline"]);
  assert.equal(loop.failure, "the run reached its deadline");
  await loop.stop();
  assert.equal(ends.length, 1);

  // The clock is read before the run_unknown retry too: a first PUT that answers past the deadline gets no second one.
  let late = 0;
  const retried: number[] = [];
  const lateEnds: string[] = [];
  const lateLoop = renewLoop({
    deadlineMs: 300_000,
    now: () => late,
    put: async () => {
      retried.push(late);
      late = 300_000;
      throw new GatewayError(401, "run_unknown", "run_unknown");
    },
    onEnd: (reason) => lateEnds.push(reason),
  });
  late = 240_000;
  t.mock.timers.tick(240_000);
  await flush();
  assert.deepEqual(retried, [240_000], "no retry at the deadline");
  assert.deepEqual(lateEnds, ["the run reached its deadline"]);

  const refusedEnds: string[] = [];
  const refused = renewLoop({ deadlineMs: 10_000_000, now: () => 0, put: async () => Promise.reject(new GatewayError(403, "run_killed", "403 run_killed")), onEnd: (r) => refusedEnds.push(r) });
  t.mock.timers.tick(240_000);
  await flush();
  t.mock.timers.tick(240_000);
  await flush();
  assert.equal(refused.failure, "403 run_killed");
  assert.deepEqual(refusedEnds, ["403 run_killed"], "a refusal is reported at once, once");
  assert.equal(refused.renewals, 0);
  // The runner's own check failing ends the loop the same way, before any PUT.
  const checkEnds: string[] = [];
  let checked = 0;
  const check = renewLoop({ deadlineMs: 10_000_000, now: () => 0, put: async () => void checked++, tick: async () => Promise.reject(new Error("the gateway moved")), onEnd: (r) => checkEnds.push(r) });
  t.mock.timers.tick(240_000);
  await flush();
  assert.deepEqual([checkEnds, checked], [["the gateway moved"], 0]);
  // An unanswered call (the gateway being replaced) is retried at the next round, not a failure.
  const firstEnds: string[] = [];
  const first = renewLoop({ deadlineMs: 10_000_000, now: () => 0, put: async () => Promise.reject(new Error("connect ECONNREFUSED /run/gateway.sock")), onEnd: (r) => firstEnds.push(r) });
  t.mock.timers.tick(240_000);
  await flush();
  t.mock.timers.tick(240_000);
  await flush();
  assert.equal(first.failure, null, "no answer is no refusal");
  assert.deepEqual(firstEnds, []);
  assert.equal(first.renewals, 0);
  // A normal stop ends nothing.
  await Promise.all([first.stop(), refused.stop(), check.stop(), lateLoop.stop()]);
  assert.deepEqual(firstEnds, []);
});

// Item 23 (F15): the deadline was checked only when a renewal round began or its timer fired, so a PUT sent just before the
// deadline and held by the gateway kept the run going past it until the reply came. The loop now keeps its own deadline timer
// from the start: at the deadline it ends once and aborts the waiting renewal. Breaks if the end waits for the held PUT, if
// the PUT isn't cancelled, or if its late answer ends the loop a second time.
test("renewal: a PUT held across the deadline doesn't delay the cutoff; the loop ends once at the deadline and cancels it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const ends: [string, number][] = [];
  let signal: AbortSignal | null = null;
  let release: (() => void) | null = null;
  const loop = renewLoop({
    deadlineMs: 241_000,
    now: () => now,
    put: (s) => {
      signal = s;
      // Held: answers only when released, or rejects when the loop cancels it.
      return new Promise<void>((resolve, reject) => {
        release = resolve;
        s.addEventListener("abort", () => reject(s.reason as Error), { once: true });
      });
    },
    onEnd: (reason) => ends.push([reason, now]),
  });
  now = 240_000;
  t.mock.timers.tick(240_000);
  await flush();
  assert.ok(signal && release, "the renewal PUT went at 240 s and is waiting");
  assert.equal((signal as AbortSignal).aborted, false);
  now = 241_000;
  t.mock.timers.tick(1_000);
  await flush();
  assert.deepEqual(ends, [["the run reached its deadline", 241_000]], "the end is at the deadline, not at the reply");
  assert.equal(loop.failure, "the run reached its deadline");
  assert.equal((signal as AbortSignal).aborted, true, "the held renewal is cancelled");
  // A late answer changes nothing, and stop returns (the cancelled PUT has settled).
  (release as unknown as () => void)();
  now = 242_000;
  t.mock.timers.tick(240_000);
  await flush();
  await loop.stop();
  assert.equal(ends.length, 1, "ended once");
  assert.equal(loop.renewals, 0);
});

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// Also k3s run F3: with `pod` the client dials the address the runner gives it at each call (the gateway Pod's, as last
// checked), on the policy's control port. Breaks if it dials a fixed address, sends without one, or trusts the address.
test("over TLS the client verifies the gateway's certificate for its fixed name against the runner's roots, at the Pod address it's given each call", { skip: !hasOpenssl && "needs openssl for a test certificate" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-tls-"));
  const right = certificate(dir, "gateway", ["gateway.blacksand.example"]);
  const wrong = certificate(dir, "other", ["other.example"]);
  const { settings } = await fakeGateway();
  const serve = (cert: { key: string; cert: string }) =>
    new Promise<https.Server>((resolve) => {
      const server = https.createServer({ key: fs.readFileSync(cert.key), cert: fs.readFileSync(cert.cert) }, (req, res) => {
        res.writeHead(req.headers.authorization === `Bearer ${BEARER}` ? 200 : 401, { "content-type": "application/json" });
        res.end("{}");
      });
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  for (const [cert, ok] of [[right, true], [wrong, false]] as const) {
    const server = await serve(cert);
    const port = (server.address() as import("node:net").AddressInfo).port;
    // The runner trusts the right certificate's issuer (it's its own CA); it dials the Pod's address, never the name.
    let address: string | null = null;
    const client = controlClient({ ...settings, control: "pod", ports: { ...settings.ports, control: port }, trustedRootsFile: right.cert }, () => address);
    try {
      await assert.rejects(client("GET", "/control/v1/runs/x/receipt"), /no checked gateway Pod address/, "nothing is sent before the Pod is checked");
      address = "127.0.0.1";
      if (ok) assert.equal((await client("GET", "/control/v1/runs/x/receipt")).status, 200, "verified for the fixed name, the bearer sent");
      else await assert.rejects(client("GET", "/control/v1/runs/x/receipt"), /certificate|altnames|self.signed|issuer/i, "another certificate is refused before anything is sent");
    } finally {
      server.close();
    }
  }
});
