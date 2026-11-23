// Copied to apps/desktop/src/updates/ in a stripped upstream checkout and run there
// (rules update-steps/state-field, update-steps/state-reducers, update-steps/progress-event):
// the update state carries the step a build is in, redrawn at each new step even inside one
// 10% band, and kept on its way to the window; progress without a step (an older CLI), or
// with one that isn't a build step, clears it; progress never goes backwards; a new build
// starts at 0 with no step; and the window shown when the app can't start says building.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import { DesktopUpdateStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";
import { reduceDesktopUpdateStateOnDownloadProgress, reduceDesktopUpdateStateOnDownloadStart } from "./updateMachine.ts";

// No test renders the window shown when the app can't start; its text is in the source.
const startupRecovery = NodeFS.readFileSync(new URL("../app/DesktopStartupRecovery.ts", import.meta.url), "utf8");

describe("blacksand update step state", () => {
  it.effect("sends each new step to the window, even inside one 10% band", () => {
    const harness = makeHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const events = [
          { percent: 25, step: "applying strip rules" },
          { percent: 26, step: "scanning for new hosts" },
          { percent: 27, step: "installing dependencies" },
          { percent: 28 },
        ];
        for (const event of events) {
          harness.emit("download-progress", event);
          yield* flushCallbacks;
        }
        const sent = harness.sentStates
          .filter((state) => state.status === "downloading")
          .map((state) => [state.downloadPercent, state.downloadStep ?? null]);
        assert.deepEqual(sent, [
          [25, "applying strip rules"],
          [26, "scanning for new hosts"],
          [27, "installing dependencies"],
          [28, null],
        ]);
        assert.equal((yield* updates.getState).downloadStep, null);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps no step that isn't a build's, and never goes backwards until a new build", () => {
    const harness = makeHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const at = function* () {
          const state = yield* updates.getState;
          return [state.downloadPercent, state.downloadStep ?? null];
        };
        harness.emit("download-progress", { percent: 100, step: "done" });
        yield* flushCallbacks;
        assert.deepEqual(yield* at(), [100, "done"]);
        // Further back, by step or by percentage: ignored.
        harness.emit("download-progress", { percent: 32, step: "typechecking" });
        harness.emit("download-progress", { percent: 99 });
        yield* flushCallbacks;
        assert.deepEqual(yield* at(), [100, "done"]);
        assert.equal((yield* updates.getState).status, "downloading");

        const fresh = reduceDesktopUpdateStateOnDownloadStart(yield* updates.getState);
        assert.deepEqual([fresh.downloadPercent, fresh.downloadStep], [0, null]);
        assert.deepEqual(reduceDesktopUpdateStateOnDownloadProgress(fresh, 32, "typechecking").downloadPercent, 32);

        // Not one of the build's steps: the percentage goes on, the step is none.
        harness.emit("download-progress", { percent: 100, step: "<img src=x onerror=alert(1)>" });
        harness.emit("download-progress", { percent: 100, step: 42 });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.deepEqual([state.downloadPercent, state.downloadStep], [100, null]);
        // The window's schema takes only the build's steps.
        const decode = Schema.decodeUnknownSync(DesktopUpdateStateSchema);
        assert.equal(decode(Schema.encodeSync(DesktopUpdateStateSchema)(state)).downloadStep, null);
        assert.throws(() => decode({ ...state, downloadStep: "<img src=x onerror=alert(1)>" }));
        assert.throws(() => decode({ ...state, downloadStep: "taking screenshots" }));
        assert.equal(decode({ ...state, downloadStep: "checking the app for network calls" }).downloadStep, "checking the app for network calls");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("a new build starts with no step", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const state = yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          return yield* updates.getState;
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      const building = reduceDesktopUpdateStateOnDownloadProgress(state, 100, "done");
      assert.equal(building.downloadStep, "done");
      const next = reduceDesktopUpdateStateOnDownloadStart(building);
      assert.equal(next.status, "downloading");
      assert.equal(next.downloadPercent, 0);
      assert.equal(next.downloadStep, null);
      assert.equal(reduceDesktopUpdateStateOnDownloadProgress(next, 5).downloadStep, null);
      // The window reads the state through upstream's IPC schema.
      const typechecking = reduceDesktopUpdateStateOnDownloadProgress(next, 32, "typechecking");
      const sent = Schema.decodeUnknownSync(DesktopUpdateStateSchema)(Schema.encodeSync(DesktopUpdateStateSchema)(typechecking));
      assert.equal(sent.downloadStep, "typechecking");
    }),
  );

  it("says building in the window shown when the app can't start", () => {
    // Two translated messages, with and without the percentage; both say building.
    assert.include(startupRecovery, 'm(msg("Building {version}. T3 Code (blacksand) restarts when the build is done."), {');
    assert.include(startupRecovery, '"Building {version} ({percent}%). T3 Code (blacksand) restarts when the build is done.",');
    assert.notInclude(startupRecovery, "Downloading {version}");
    assert.notInclude(startupRecovery, "when the download is done");
  });
});
