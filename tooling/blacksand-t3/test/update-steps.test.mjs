// node --test test/*.test.mjs: an update names the step it's in (lib/events.mjs STEPS),
// from the CLI's log line through the build account's event stream to the app, which
// shows only names from that list. Events reach stdout only from blacksand's own code:
// a child process (upstream's build scripts, npm) writes to stderr, and nothing else
// this process prints can start a line that reads as an event. The build account may
// name only its own steps, and never take the update backwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { EVENT_PREFIX, STEPS, parseEvent, plain, stepEvent } from "../lib/events.mjs";
import { makeRules } from "../lib/rules.mjs";

const REPO = path.join(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(REPO, file), "utf8");
const GARBAGE = [undefined, null, 42, "", "Installing dependencies", "installing dependencies ", "<img src=x onerror=alert(1)>", "__proto__", "constructor", "toString", ["typechecking"], { step: "typechecking" }];
const OWNER = ["fetching upstream", "verifying the pin", "signing", "checking the app for network calls", "staging", "installing", "done"];
const percentOf = (step) => STEPS.find((s) => s.step === step).percent;
const forged = (step) => `${EVENT_PREFIX}${JSON.stringify({ type: "progress", percent: 999, step })}`;

/**
 * Runs `body` (module code, with `events` and `util` imported) in a node of its own
 * against a copy of lib/, so its log lines go to the copy's state/; returns its
 * stdout's lines, what parseEvent makes of each, and its stderr.
 */
function cli(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-steps-"));
  fs.mkdirSync(path.join(root, "lib"));
  for (const name of ["events.mjs", "util.mjs", "git.mjs"]) fs.copyFileSync(path.join(REPO, "lib", name), path.join(root, "lib", name));
  const url = (name) => JSON.stringify(pathToFileURL(path.join(root, "lib", name)).href);
  const script = `const events = await import(${url("events.mjs")}); const util = await import(${url("util.mjs")});\n${body}`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, BLACKSAND_T3_ROLE: "" } });
  try {
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split("\n").filter(Boolean);
    const log = fs.existsSync(path.join(root, "state", "blacksand-t3.log")) ? fs.readFileSync(path.join(root, "state", "blacksand-t3.log"), "utf8") : "";
    return { lines, events: lines.map(parseEvent).filter(Boolean), stderr: result.stderr, log };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The events `relayProgress` sends for each of `steps` (after `before`, module code), as [percent, step]. */
const relayed = (steps, before = "") =>
  cli(`events.enableEvents(true); ${before}\nfor (const step of ${JSON.stringify(steps)}) events.relayProgress(events.parseEvent(${JSON.stringify(EVENT_PREFIX)} + JSON.stringify({ type: "progress", percent: 999, step })));`)
    .events.filter((event) => event.type === "progress")
    .map(({ percent, step }) => [percent, step]);

test("the steps run from 0 to 100, each further along than the last, each named once", () => {
  assert.ok(STEPS.length >= 12 && STEPS.length <= 15, `${STEPS.length} steps`);
  assert.equal(STEPS[0].percent, 0);
  assert.deepEqual(STEPS.at(-1), { step: "done", percent: 100 });
  for (let i = 1; i < STEPS.length; i++) assert.ok(STEPS[i].percent > STEPS[i - 1].percent, `${STEPS[i].step} after ${STEPS[i - 1].step}`);
  assert.equal(new Set(STEPS.map(({ step }) => step)).size, STEPS.length);
  for (const { step } of STEPS) assert.match(step, /^[a-z][a-z ]{2,40}$/, "plain, short and lower case");
  // The build account's steps sit between the owner's first and last ones.
  assert.deepEqual(STEPS.filter(({ build }) => !build).map(({ step }) => step), OWNER);
  const build = STEPS.filter(({ build }) => build);
  assert.ok(build.length && build[0].percent > percentOf("verifying the pin") && build.at(-1).percent < percentOf("signing"));
});

test("a step's event is { type, percent, step }; anything else is no step", () => {
  assert.deepEqual(stepEvent("installing dependencies"), { type: "progress", percent: 31, step: "installing dependencies" });
  for (const { step, percent } of STEPS) assert.deepEqual(stepEvent(step), { type: "progress", percent, step });
  for (const value of GARBAGE) assert.equal(stepEvent(value), null, String(value));
});

test("the build account's steps reach the app with STEPS' percent, in order; the owner's steps never come from it", () => {
  const build = STEPS.filter(({ build }) => build);
  assert.deepEqual(relayed(build.map(({ step }) => step)), build.map(({ step, percent }) => [percent, step]));
  // Done, then typechecking: done isn't the account's to say, and typechecking still goes on.
  assert.deepEqual(relayed(["done", "typechecking"]), [[percentOf("typechecking"), "typechecking"]]);
  // None of these goes on, so none moves the mark the next is held to: one run checks them all.
  assert.deepEqual(relayed([...OWNER, ...GARBAGE]), []);
  assert.deepEqual(cli(`events.enableEvents(true); for (const event of [null, undefined, {}, "progress"]) events.relayProgress(event);`).events, []);
});

test("progress never goes backwards within an update, and starts over with the next", () => {
  assert.deepEqual(relayed(["smoke testing", "typechecking", "smoke testing", "building the app"]), [[percentOf("smoke testing"), "smoke testing"]]);
  // After the owner's own later step, nothing the account says goes on.
  assert.deepEqual(relayed(["typechecking"], 'events.progress("signing");'), [[percentOf("signing"), "signing"]]);
  // The owner's "fetching upstream" starts the next update from 0.
  const again = cli(`events.enableEvents(true);
    events.progress("fetching upstream"); events.relayProgress({ type: "progress", step: "typechecking" });
    events.progress("done"); events.relayProgress({ type: "progress", step: "typechecking" });
    events.progress("fetching upstream"); events.relayProgress({ type: "progress", step: "typechecking" });`);
  assert.deepEqual(
    again.events.map(({ step }) => step),
    ["fetching upstream", "typechecking", "done", "fetching upstream", "typechecking"],
  );
});

test("a child process's output never reaches stdout, so it can't be read as an event", () => {
  const child = `process.stdout.write(${JSON.stringify(forged("done") + "\n")}); process.stderr.write(${JSON.stringify(forged("staging") + "\n")});`;
  const out = cli(`events.enableEvents(true);
    events.emit({ type: "progress", percent: 0, step: "fetching upstream" });
    util.run(process.execPath, ["-e", ${JSON.stringify(child)}]);
    await util.runTail(process.execPath, ["-e", ${JSON.stringify(child)}]);
    // A child's stdout split mid-line, as a pipe may deliver it.
    await util.runTail("/bin/sh", ["-c", ${JSON.stringify(`printf 'x\\nblacksand:ev'; sleep 0.2; printf '${forged("done").slice("blacksand:ev".length)}\\n'`)}]);`);
  assert.deepEqual(out.events, [{ type: "progress", percent: 0, step: "fetching upstream" }]);
  assert.equal(out.lines.length, 1, out.lines.join("\n"));
  // Still shown, on stderr.
  assert.equal(out.stderr.split(forged("done")).length - 1, 3);
  assert.equal(out.stderr.split(forged("staging")).length - 1, 2);
});

test("nothing else blacksand prints can start a line that reads as an event", () => {
  const out = cli(`events.enableEvents(true);
    util.log(${JSON.stringify(`build failed:\n${forged("done")}\r${forged("staging")}`)});
    console.log(${JSON.stringify(forged("installing"))});
    process.stdout.write(Buffer.from(${JSON.stringify(forged("signing") + "\n")}));
    events.progress("typechecking");`);
  assert.deepEqual(out.events, [{ type: "progress", percent: percentOf("typechecking"), step: "typechecking" }]);
  for (const step of ["done", "staging", "installing", "signing"]) assert.ok(out.lines.some((line) => line.includes(forged(step))), `${step} still printed, as text`);
  // The log file keeps what was said as it was.
  assert.match(out.log, new RegExp(`\\n${forged("done").replace(/[{}"[\]]/g, "\\$&")}\\r`));
  assert.equal(plain(`a\n${EVENT_PREFIX}{}\r${EVENT_PREFIX}{}`), `a\n ${EVENT_PREFIX}{}\r ${EVENT_PREFIX}{}`);
  assert.equal(plain(`${EVENT_PREFIX}{}`), ` ${EVENT_PREFIX}{}`);
  assert.equal(plain("blacksand:events"), "blacksand:events");
});

test("nor can output that splits the prefix across writes, strings or Buffers, at any point", () => {
  const line = `${forged("done")}\n`;
  const out = cli(`events.enableEvents(true);
    const line = ${JSON.stringify(line)};
    const as = (text, buffer) => (buffer ? Buffer.from(text) : text);
    for (let at = 0; at <= ${EVENT_PREFIX.length}; at++) {
      for (const [a, b] of [[false, false], [false, true], [true, false], [true, true]]) {
        process.stdout.write(as(line.slice(0, at), a));
        process.stdout.write(as(line.slice(at), b));
      }
    }
    for (const char of line) process.stdout.write(char);
    process.stdout.write("x\\r" + line.slice(0, 5));
    process.stdout.write(line.slice(5));
    process.stdout.write("y\\r");
    process.stdout.write(line.slice(0, 5));
    process.stdout.write(line.slice(5));
    events.emit({ type: "progress", percent: 0, step: "fetching upstream" });
    process.stdout.write("bl");
    process.stdout.write(Buffer.from(line.slice(2)));`);
  assert.deepEqual(out.events, [{ type: "progress", percent: 0, step: "fetching upstream" }]);
  assert.equal(out.lines.length, (EVENT_PREFIX.length + 1) * 4 + 5, out.lines.join("\n"));
  for (const text of out.lines.filter((text) => !parseEvent(text))) assert.ok(text.includes(forged("done")), text);
  assert.ok(out.lines.includes(`y\r ${forged("done")}`), "a carriage return starts a line too");
  // An event ends its line, though ordinary output had left one open before it.
  const after = cli(`events.enableEvents(true);
    process.stdout.write("abc");
    events.emit({ type: "progress", percent: 0, step: "fetching upstream" });
    process.stdout.write("bl");
    process.stdout.write(${JSON.stringify(line.slice(2))});`);
  assert.deepEqual(after.events, []);
  // Mid-line, nothing is changed; a partial prefix at the end of a line's text is.
  assert.equal(plain(`${EVENT_PREFIX}{}\nblack`, false), `${EVENT_PREFIX}{}\n black`);
  assert.equal(plain("blacksand:eve"), " blacksand:eve");
  assert.equal(plain("blacksand:eve\n"), "blacksand:eve\n");
});

// Two keep it: blacksand's own CLI, run holding the update lock; and the packager's
// tool shims (lib/stage-install.mjs), whose stdout is upstream's packager's, which
// runTail already sends to stderr.
test("no child process blacksand starts gets its stdout, but its own CLI's and the packager's shims'", () => {
  const files = [
    "bin/t3",
    ...fs.readdirSync(path.join(REPO, "lib")).filter((name) => name.endsWith(".mjs")).map((name) => `lib/${name}`),
    ...fs.readdirSync(path.join(REPO, "lib", "platform")).filter((name) => name.endsWith(".mjs")).map((name) => `lib/platform/${name}`),
  ];
  const inherited = [];
  for (const file of files.filter((file) => file !== "lib/rules.mjs")) {
    for (const match of read(file).matchAll(/stdio: ("inherit"|\[[^\]]*\])/g)) {
      const second = match[1] === '"inherit"' ? "inherit" : match[1].slice(1, -1).split(",")[1]?.trim();
      if (second === '"inherit"' || second === "inherit") inherited.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(inherited, ['lib/lock.mjs: stdio: ["inherit", "inherit", "inherit", release.fd]', 'lib/stage-install.mjs: stdio: "inherit"']);
  assert.match(read("lib/lock.mjs"), /export async function runHoldingLock\(release, command, args/);
  assert.match(read("lib/util.mjs"), /export const CHILD_STDIO = \["inherit", 2, 2\];/);
  assert.match(read("lib/util.mjs"), /relay\(child\.stdout, process\.stderr\);\n\s*relay\(child\.stderr, process\.stderr\);/);
});

test("bin/t3 relays the build account's progress events whole", () => {
  assert.match(read("bin/t3"), /if \(event\.type === "progress"\) relayProgress\(event\);/);
  assert.match(read("lib/builder.mjs"), /const event = parseEvent\(line\);[\s\S]{0,400}onEvent\(event\);/);
});

test("every step is started somewhere, and nothing starts a step that isn't one", () => {
  const sources = ["bin/t3", "lib/build.mjs", "lib/platform/macos.mjs"].map(read).join("\n");
  const started = [...sources.matchAll(/\b(?:progress|onStep)\(\s*("[^"]*")/g), ...sources.matchAll(/progress\(stageOnly\(\) \? ("[^"]*") : ("[^"]*")\)/g)]
    .flatMap((match) => match.slice(1).filter(Boolean))
    .map((literal) => JSON.parse(literal));
  assert.deepEqual([...new Set(started)].sort(), STEPS.map(({ step }) => step).sort());
  assert.doesNotMatch(sources, /\bprogress\(\d/, "no bare percentages left");
});

test("the app's code and its update state take the step list from STEPS, written in by the rules", () => {
  const names = STEPS.map(({ step }) => step);
  const updater = read("lib/files/BlacksandUpdater.ts");
  assert.match(updater, /const BUILD_STEPS: ReadonlySet<string> = new Set\(__BLACKSAND_T3_STEPS__\);/);
  for (const step of names) assert.ok(!updater.includes(JSON.stringify(step)), `no copy of "${step}" in BlacksandUpdater.ts`);
  assert.match(updater, /const step = buildStepOf\(event\.step\);/);
  assert.match(updater, /emitter\.emit\("download-progress", \{ percent: event\.percent, step \}\);/);

  const rules = makeRules({ updater: { node: "/n", launcher: "/l", path: "/p" }, build: null });
  const written = rules.find((rule) => rule.id === "desktop/updater-file").content;
  assert.ok(written.includes(`new Set(${JSON.stringify(names)});`));
  assert.doesNotMatch(written, /__BLACKSAND_T3_/);
  const replaced = rules.filter((rule) => rule.id.startsWith("update-steps/")).flatMap((rule) => rule.edits.map((edit) => edit.replace)).join("\n");
  assert.ok(replaced.includes(`export const DesktopUpdateStepSchema = Schema.Literals(${JSON.stringify(names)});`));
  assert.match(replaced, /downloadStep: Schema\.optionalKey\(Schema\.NullOr\(DesktopUpdateStepSchema\)\)/);
  assert.match(replaced, /downloadStep\?: DesktopUpdateStep \| null;/);
  assert.match(replaced, /const step = Schema\.is\(DesktopUpdateStepSchema\)\(progress\.step\) \? progress\.step : null;/);
  assert.match(replaced, /if \(state\.status === "downloading" && percent < \(state\.downloadPercent \?\? 0\)\) return state;/);
  assert.doesNotMatch(replaced, /Schema\.String/);
});

test("the CLI prints each step as it starts, under the same name", () => {
  const out = cli(`events.enableEvents(true); events.progress("typechecking"); try { events.progress("compiling"); } catch (error) { console.log("refused: " + error.message); }`);
  const percent = percentOf("typechecking");
  assert.match(out.lines[0], new RegExp(`^\\[blacksand-t3 \\S+\\] update step: typechecking \\(${percent}%\\)$`));
  assert.equal(out.lines[1], `${EVENT_PREFIX}{"type":"progress","percent":${percent},"step":"typechecking"}`);
  assert.equal(out.lines[2], "refused: not an update step: compiling");
  assert.match(out.log, new RegExp(`update step: typechecking \\(${percent}%\\)\\n$`));
});
