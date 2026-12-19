// @effect-diagnostics nodeBuiltinImport:off -- Mirrors electron-updater: an event emitter driving a child process, outside any fiber.
// blacksand: updates come from bin/t3, which rebuilds the app from
// upstream source (strip, build, verify, smoke test) instead of downloading a
// release. This implements upstream's ElectronUpdater service on top of that
// CLI, so the sidebar button, app menu and Settings drive it unchanged:
//   check    -> `blacksand t3 poll`, download -> `blacksand t3 update --stage-only`,
//   install  -> `blacksand t3 apply` once this process has quit.
// Only checks the user starts reach the network (isManualCheck); the startup
// and background polls read local state.
//
// A download builds exactly the commit the check offered (--expect-sha): if the
// approved release has moved since, the CLI refuses rather than build another.
// An install names the build this app announced as downloaded (--expect-sha,
// --expect-blacksand), so a different one staged meanwhile (the hourly updater
// moving on) stays staged instead of being installed in its place.

import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ElectronUpdater from "./ElectronUpdater.ts";

// Written in by blacksand when it builds this app: the CLI that built it and
// the PATH that build ran with (git, pnpm and Rust are on it).
const NODE: string = __BLACKSAND_T3_NODE__;
const LAUNCHER: string = __BLACKSAND_T3_LAUNCHER__;
const PATH: string = __BLACKSAND_T3_PATH__;

const EVENT_PREFIX = "blacksand:event ";
const MANUAL_CHECK_REASONS = new Set(["web-ui", "menu", "remote-update", "channel-change"]);

export const isManualCheck = (reason: string): boolean => MANUAL_CHECK_REASONS.has(reason);

interface CliEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

interface AvailableUpdate {
  readonly ref: string;
  /** The upstream commit the CLI approved (pin.json's, when the channel is pinned). */
  readonly sha: string;
  readonly version: string;
  readonly staged: boolean;
  /** The blacksand commit a staged build was made with. */
  readonly blacksand?: string | null;
  readonly releaseNotes: ReadonlyArray<{ readonly version: string; readonly note: string }>;
}

/** Strictly validated L0 host-only evaluation projection (zero untrusted guest strings). */
export interface BlacksandEvaluation {
  readonly driftId: string | null;
  readonly tool: "blacksand-t3";
  readonly channel: "nightly" | "preview" | "stable";
  readonly needs: "fix" | "owner" | "maintainer";
  readonly reasonClass: string;
  readonly fromRef: string | null;
  readonly toRef: string | null;
  readonly toVersion: string | null;
  readonly brokenRuleIds: ReadonlyArray<string>;
  readonly fallbackVersion: string | null;
  readonly repoRoot: string | null;
  readonly verifiedBranch: string;
  readonly updatedAt: string;
}

/** The build this app announced as downloaded: what "restart to update" may install. */
interface StagedBuild {
  readonly sha: string;
  readonly blacksand: string | null;
  readonly version: string;
}

const SHA = /^[0-9a-f]{40}$/;
const DRIFT_ID = /^dr_[a-z2-7]{26}$/;
const REASON_CLASS = /^[a-z0-9_]{1,48}$/;
const RULE_ID = /^[a-z0-9][a-z0-9/_-]{0,127}$/;
const CANONICAL_REF = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:nightly|preview)\.\d{8}\.(?:0|[1-9]\d*))?$/;
const CANONICAL_VER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:nightly|preview)\.\d{8}\.(?:0|[1-9]\d*))?$/;
const EVAL_CHANNELS = new Set(["nightly", "preview", "stable"]);
const EVAL_NEEDS = new Set(["fix", "owner", "maintainer"]);

/** Validates a host-only L0 evaluation block from `blacksand t3 poll --json`. */
export function parseBlacksandEvaluation(raw: unknown): BlacksandEvaluation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.tool !== "blacksand-t3") return null;
  if (typeof obj.channel !== "string" || !EVAL_CHANNELS.has(obj.channel)) return null;
  if (typeof obj.needs !== "string" || !EVAL_NEEDS.has(obj.needs)) return null;
  if (typeof obj.reasonClass !== "string" || !REASON_CLASS.test(obj.reasonClass)) return null;
  const driftId = obj.driftId === null || obj.driftId === undefined ? null : typeof obj.driftId === "string" && DRIFT_ID.test(obj.driftId) ? obj.driftId : null;
  if (obj.driftId !== null && obj.driftId !== undefined && driftId === null) return null;
  const fromRef = typeof obj.fromRef === "string" && CANONICAL_REF.test(obj.fromRef) ? obj.fromRef : null;
  const toRef = typeof obj.toRef === "string" && CANONICAL_REF.test(obj.toRef) ? obj.toRef : null;
  const toVersion = typeof obj.toVersion === "string" && CANONICAL_VER.test(obj.toVersion) ? obj.toVersion : null;
  const fallbackVersion = typeof obj.fallbackVersion === "string" && CANONICAL_VER.test(obj.fallbackVersion) ? obj.fallbackVersion : null;
  const brokenRuleIds = Array.isArray(obj.brokenRuleIds)
    ? obj.brokenRuleIds.filter((id): id is string => typeof id === "string" && RULE_ID.test(id)).slice(0, 20)
    : [];
  const repoRoot =
    typeof obj.repoRoot === "string" && NodePath.isAbsolute(obj.repoRoot) && !/[\x00-\x1f\x7f]/.test(obj.repoRoot)
      ? obj.repoRoot
      : null;
  const verifiedBranch = obj.verifiedBranch === "main" ? "main" : "main";
  const updatedAt = typeof obj.updatedAt === "string" && !Number.isNaN(Date.parse(obj.updatedAt)) ? obj.updatedAt : new Date().toISOString();
  return {
    driftId,
    tool: "blacksand-t3",
    channel: obj.channel as BlacksandEvaluation["channel"],
    needs: obj.needs as BlacksandEvaluation["needs"],
    reasonClass: obj.reasonClass,
    fromRef,
    toRef,
    toVersion,
    brokenRuleIds,
    fallbackVersion,
    repoRoot,
    verifiedBranch,
    updatedAt,
  };
}

// The steps `blacksand t3 update` names in its progress events, written in from
// blacksand-t3's lib/events.mjs STEPS. Any other text is no step: the app then
// shows the generic label, as for a CLI that names none.
const BUILD_STEPS: ReadonlySet<string> = new Set(__BLACKSAND_T3_STEPS__);

export const buildStepOf = (value: unknown): string | null =>
  typeof value === "string" && BUILD_STEPS.has(value) ? value : null;

const emitter = new NodeEvents.EventEmitter();
let channel = "latest";
let allowDowngrade = false;
let announced: AvailableUpdate | null = null;
let downloaded: StagedBuild | null = null;

function announceDownloaded(build: StagedBuild) {
  downloaded = build;
  emitter.emit("update-downloaded", { version: build.version });
}

// Upstream's messages are fixed ("Electron updater failed to download the
// update…") and the UI shows only the message, so a failed build would never
// say why. These keep upstream's tags and show the CLI's reason instead.
const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

class CheckFailed extends ElectronUpdater.ElectronUpdaterCheckForUpdatesError {
  override get message(): string {
    return `Could not check for updates: ${reasonOf(this.cause)}`;
  }
}

class BuildFailed extends ElectronUpdater.ElectronUpdaterDownloadUpdateError {
  override get message(): string {
    return reasonOf(this.cause);
  }
}

/** A failed build's reason, led by the step it failed in when one was named. */
const buildFailure = (step: string | null, reason: string): string =>
  `Could not build update${step ? ` (${step})` : ""}: ${reason}`;

function cliEnv(): NodeJS.ProcessEnv {
  // ELECTRON_RUN_AS_NODE and the app's own T3CODE_* settings must not reach
  // the build or the relaunched app.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ELECTRON_|T3CODE_|NODE_OPTIONS$)/.test(key)),
  );
  return { ...env, PATH };
}

function runCli(args: ReadonlyArray<string>, onEvent: (event: CliEvent) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(NODE, [LAUNCHER, ...args, "--json"], {
      env: cliEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let failure: string | null = null;
    let stderrTail = "";
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(EVENT_PREFIX)) return;
      let event: CliEvent;
      try {
        event = JSON.parse(line.slice(EVENT_PREFIX.length)) as CliEvent;
      } catch {
        return;
      }
      if (event.type === "error") failure = String(event.message);
      onEvent(event);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(failure ?? (stderrTail.trim() || `blacksand ${args[0]} exited with ${code}`)));
    });
  });
}

const check = (offline: boolean) =>
  Effect.suspend(() => {
    const checkChannel = channel;
    return Effect.tryPromise({
      try: async () => {
        emitter.emit("checking-for-update");
        const result: { update: AvailableUpdate | null; evaluation: BlacksandEvaluation | null } = {
          update: null,
          evaluation: null,
        };
        await runCli(
          [
            "poll",
            "--channel",
            checkChannel,
            ...(offline ? ["--offline"] : []),
            ...(allowDowngrade ? ["--allow-downgrade"] : []),
          ],
          (event) => {
            if (event.type === "poll") {
              result.update = (event.update as AvailableUpdate | null) ?? null;
              result.evaluation = parseBlacksandEvaluation(event.evaluation);
            }
          },
        );
        const update = result.update;
        if (update && !SHA.test(String(update.sha))) throw new Error("blacksand t3 poll named no commit for the update");
        announced = update;
        emitter.emit("blacksand-evaluation", result.evaluation);
        if (!update) {
          downloaded = null;
          emitter.emit("update-not-available");
          return;
        }
        const { version, releaseNotes } = update;
        emitter.emit("update-available", { version, releaseNotes });
        if (update.staged) announceDownloaded({ sha: update.sha, blacksand: update.blacksand ?? null, version });
        else downloaded = null;
      },
      catch: (cause) => new CheckFailed({ channel: checkChannel, cause }),
    });
  });

/** Fetches upstream tags; only for checks the user starts. */
export const checkUpstream = check(false);

/** @public Service construction is part of the canonical Effect module API. */
export const make = ElectronUpdater.ElectronUpdater.of({
  setFeedURL: () => Effect.void,
  setAutoDownload: () => Effect.void,
  setAutoInstallOnAppQuit: () => Effect.void,
  setChannel: (value) =>
    Effect.sync(() => {
      channel = value;
    }),
  setAllowPrerelease: () => Effect.void,
  allowDowngrade: Effect.sync(() => allowDowngrade),
  setAllowDowngrade: (value) =>
    Effect.sync(() => {
      allowDowngrade = value;
    }),
  setFullChangelog: () => Effect.void,
  setDisableDifferentialDownload: () => Effect.void,
  checkForUpdates: (_manualInstall?: boolean) => check(true),
  downloadUpdate: Effect.suspend(() => {
    const target = announced;
    const downloadChannel = channel;
    return Effect.tryPromise({
      try: async () => {
        if (!target) throw new Error("No update to build; check for updates first.");
        // The channel and downgrade setting the check used, so the CLI approves the same release.
        const staged: { build: StagedBuild | null } = { build: null };
        let lastStep: string | null = null;
        await runCli(
          [
            "update",
            "--channel",
            downloadChannel,
            ...(allowDowngrade ? ["--allow-downgrade"] : []),
            "--expect-sha",
            target.sha,
            "--stage-only",
          ],
          (event) => {
            if (event.type === "progress") {
              const step = buildStepOf(event.step);
              if (step) lastStep = step;
              const { completed, total } = event;
              const label = (step === "verifying dependencies" || step === "checking security advisories") &&
                typeof completed === "number" && Number.isSafeInteger(completed) &&
                typeof total === "number" && Number.isSafeInteger(total) && completed >= 0 && completed <= total && total > 0
                ? `${step === "checking security advisories" ? "Downloading advisories" : "Verifying dependencies"} (${completed} of ${total})`
                : step;
              emitter.emit("download-progress", { percent: event.percent, step: label });
            }
            if (event.type === "staged" && event.sha === target.sha) {
              staged.build = { sha: target.sha, blacksand: typeof event.blacksand === "string" ? event.blacksand : null, version: target.version };
            }
          },
        ).catch((error: unknown) => {
          throw new Error(buildFailure(lastStep, reasonOf(error)));
        });
        if (!staged.build) throw new Error(`blacksand staged nothing for ${target.version}; check for updates again.`);
        announceDownloaded(staged.build);
      },
      catch: (cause) => new BuildFailed({ channel: downloadChannel, cause }),
    });
  }),
  // Upstream stages a downloaded ZIP with macOS Squirrel here. `blacksand t3 apply`
  // installs the staged build after quit instead, so there is nothing to prepare.
  prepareInstall: Effect.void,
  quitAndInstall: ({ isSilent, isForceRunAfter }) =>
    Effect.try({
      try: () => {
        if (!NodeFs.existsSync(NODE) || !NodeFs.existsSync(LAUNCHER)) {
          throw new Error(`blacksand CLI not found (${NODE} ${LAUNCHER})`);
        }
        const build = downloaded;
        if (!build) throw new Error("No downloaded update to install; check for updates first.");
        // Swaps the staged build in once this process has exited, then relaunches;
        // only the build announced here, checked under the CLI's update lock.
        const expect = ["--expect-sha", build.sha, ...(build.blacksand ? ["--expect-blacksand", build.blacksand] : [])];
        const child = NodeChildProcess.spawn(NODE, [LAUNCHER, "apply", "--wait-pid", String(process.pid), ...expect], {
          detached: true,
          stdio: "ignore",
          env: cliEnv(),
        });
        // A failed spawn leaves pid undefined (handled below) and then emits
        // "error"; without a listener that would crash the main process.
        child.once("error", () => {});
        if (child.pid === undefined) throw new Error("could not start blacksand t3 apply");
        child.unref();
        Electron.app.quit();
      },
      catch: (cause) =>
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({ channel, isSilent, isForceRunAfter, cause }),
    }),
  on: (eventName, listener) => {
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.acquireRelease(
      Effect.sync(() => {
        emitter.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          emitter.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  },
});

export const layer = Layer.succeed(ElectronUpdater.ElectronUpdater, make);
