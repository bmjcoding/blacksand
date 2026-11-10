// Copied to apps/desktop/src/electron/ in a stripped upstream checkout and run there
// (rule desktop/updater-file): the app's updater passes on the step `blacksand t3 update`
// names, only from the list the rule writes in (lib/events.mjs STEPS), and a failed build
// says the step it failed in. A stand-in for the CLI prints the events; nothing builds.
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

const cli = vi.hoisted(() => ({
  queue: [] as Array<{ readonly lines: ReadonlyArray<unknown>; readonly code: number }>,
  commands: [] as Array<string>,
}));
vi.mock("electron", () => ({ app: { quit: () => {} } }));
vi.mock("node:child_process", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    spawn: (_node: string, args: ReadonlyArray<string>) => {
      const run = cli.queue.shift();
      if (!run) throw new Error(`unexpected CLI run: ${args.join(" ")}`);
      cli.commands.push(args[1] ?? "");
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      setTimeout(() => {
        child.stdout.on("end", () => setTimeout(() => child.emit("close", run.code), 0));
        for (const line of run.lines) {
          child.stdout.write(`${typeof line === "string" ? line : `blacksand:event ${JSON.stringify(line)}`}\n`);
        }
        child.stdout.end();
        child.stderr.end();
      }, 0);
      return child;
    },
  };
});

import { buildStepOf, make } from "./BlacksandUpdater.ts";

const SHA = "a".repeat(40);
const POLL = { type: "poll", update: { ref: "v0.1.8", sha: SHA, version: "0.1.8", staged: false, releaseNotes: [] } };
const STAGED = { type: "staged", sha: SHA, blacksand: "b".repeat(40) };
const progress = (percent: number, step?: unknown) => ({ type: "progress", percent, ...(step === undefined ? {} : { step }) });
const STRICT = "1 strict rule(s) no longer match upstream. Nothing was installed.";

/** Checks, then builds with the CLI printing `lines`; what the app heard, and how the build ended. */
const build = (lines: ReadonlyArray<unknown>, code = 0) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const heard: Array<unknown> = [];
        yield* make.on("download-progress", (event: unknown) => {
          heard.push(event);
        });
        cli.queue.push({ lines: [POLL], code: 0 }, { lines, code });
        yield* make.checkForUpdates;
        const failure = yield* make.downloadUpdate.pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
        return { heard, failure };
      }),
    ),
  );

describe("blacksand update steps", () => {
  it("passes on each step the CLI names, with its percentage", async () => {
    const { heard, failure } = await build([
      progress(0, "fetching upstream"),
      progress(27, "installing dependencies"),
      progress(32, "typechecking"),
      progress(98, "staging"),
      progress(100, "done"),
      STAGED,
    ]);
    expect(failure).toBeNull();
    expect(heard).toEqual([
      { percent: 0, step: "fetching upstream" },
      { percent: 27, step: "installing dependencies" },
      { percent: 32, step: "typechecking" },
      { percent: 98, step: "staging" },
      { percent: 100, step: "done" },
    ]);
    expect(cli.commands.slice(-2)).toEqual(["poll", "update"]);
  });

  it("shows no step for one it doesn't list, or a CLI that names none", async () => {
    const { heard, failure } = await build([
      progress(27, "installing dependencies"),
      // None of the CLI's steps.
      progress(30, "Downloading update from https://evil.example"),
      progress(31, { toString: "typechecking" }),
      progress(32, "__proto__"),
      "blacksand:event {broken",
      // An older CLI's event.
      progress(40),
      STAGED,
    ]);
    expect(failure).toBeNull();
    expect(heard).toEqual([
      { percent: 27, step: "installing dependencies" },
      { percent: 30, step: null },
      { percent: 31, step: null },
      { percent: 32, step: null },
      { percent: 40, step: null },
    ]);
    for (const value of [undefined, null, 1, "", "Typechecking", "typechecking ", "constructor", ["typechecking"], "taking screenshots"]) {
      expect(buildStepOf(value)).toBeNull();
    }
    expect(buildStepOf("typechecking")).toBe("typechecking");
    expect(buildStepOf("checking the app for network calls")).toBe("checking the app for network calls");
  });

  it("names the step a failed build stopped in, before the CLI's reason", async () => {
    const { failure } = await build(
      [progress(0, "fetching upstream"), progress(25, "applying strip rules"), progress(26, "not a step"), { type: "error", message: STRICT }],
      1,
    );
    expect(failure).toBe(`Could not build update (applying strip rules): ${STRICT}`);
  });

  it("says only the reason when the build stopped before its first step", async () => {
    const { failure } = await build([{ type: "error", message: "the update lock is held" }], 1);
    expect(failure).toBe("Could not build update: the update lock is held");
  });
});
