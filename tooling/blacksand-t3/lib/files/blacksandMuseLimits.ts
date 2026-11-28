// Muse's usage limits in Usage → Limits (rules provider/muse-usage-limits-*).
// Muse reports its 5-hour and weekly readings in usage/changed during a session, and
// `muse usage --json` (Muse 1.4.13 and later) reads them without a turn. Each status
// check runs that command, only once you allow the instance's usage access (Usage, or
// Settings → Providers), and the app shows the newer of the two readings.
import type {
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { clampPercent, makeUsageLimits, needsUsageAccessLimits } from "@t3tools/provider-core/server/usageLimits";
import { MuseSubscriptionUsage } from "./protocol.ts";
import { makeMuseEnvironment, museLaunch } from "./sdk.ts";

const WEEK_MINS = 7 * 24 * 60;

// Every instant is bounded to what a Date holds (MuseSubscriptionUsage's bounds).
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** A Muse allowance: usage/changed's, or `muse usage`'s, which gives no window length. */
interface MuseAllowance {
  readonly window: {
    readonly usedPercent: number;
    readonly resetsAtMs: number;
    readonly windowDurationMins?: number;
  };
  readonly weekly: { readonly usedPercent: number; readonly resetsAtMs: number };
}

/** One Muse reading as the Session and Weekly rows Claude and Codex show. */
export function museUsageToUpdate(usage: MuseAllowance): ProviderUsageLimitsUpdate {
  const { window, weekly } = usage;
  return {
    windows: [
      {
        // Upstream's id for this row, which its own mapping of usage/changed uses since 0.1.11-nightly.20261117.4838.
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: clampPercent(window.usedPercent),
        resetsAt: iso(window.resetsAtMs),
        // The row takes whole minutes that fit an int; usage/changed sends 300, and
        // `muse usage` sends none, so the row has none.
        ...(Number.isSafeInteger(window.windowDurationMins)
          ? { windowDurationMins: window.windowDurationMins }
          : {}),
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: clampPercent(weekly.usedPercent),
        resetsAt: iso(weekly.resetsAtMs),
        windowDurationMins: WEEK_MINS,
      },
    ],
  };
}

// `muse usage --json`, schema 1, read with usage/changed's bounds. Muse can send no usage
// (before a window's first use, say): without both windows the command shows nothing,
// so a missing reading never shows as unused.
const { weekly: Allowance, observedAtMs: Instant } = MuseSubscriptionUsage.fields;
const decodeUsageCommand = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      allowance: Schema.Struct({ window: Allowance, weekly: Allowance, asOfMs: Instant }),
    }),
  ),
);

/** `muse usage` arrived in Muse 1.4.13. */
export function hasMuseUsageCommand(version: string | null | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  return major !== 1 ? major > 1 : minor !== 4 ? minor > 4 : patch >= 13;
}

export const MUSE_USAGE_TIMEOUT_MS = 10_000;

export interface MuseUsageCommandOptions {
  readonly binaryPath: string;
  /** The instance's Muse environment, as its sessions get it. */
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

/**
 * Runs `muse usage --json`: one read of the allowance, no prompt and no model turn. A
 * failure, a timeout or output it can't read gives no limits, and nothing of Muse's
 * output or errors is kept.
 */
export const readMuseUsage = Effect.fn("readMuseUsage")(
  function* (options: MuseUsageCommandOptions) {
    // Muse's login, never an API key; no update, install or telemetry, whatever the instance's env says.
    const env = {
      ...makeMuseEnvironment(options.environment),
      MUSE_LAUNCHER_INSTALL: "0",
      TBH_DISABLE_TELEMETRY: "1",
      DO_NOT_TRACK: "1",
    };
    const launch = yield* museLaunch(options.binaryPath, env);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(launch.command, [...launch.args, "usage", "--json"], {
        env,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }), child.exitCode],
      { concurrency: "unbounded" },
    );
    // Output past the cap is cut short, and a valid prefix isn't the whole answer.
    if (Number(exitCode) !== 0 || stdout.truncated || stdout.invalidUtf8) return undefined;
    return Option.match(decodeUsageCommand(stdout.text), {
      onNone: () => undefined,
      onSome: ({ allowance }): ServerProviderUsageLimits =>
        makeUsageLimits({ ...museUsageToUpdate(allowance), checkedAt: iso(allowance.asOfMs) }),
    });
  },
  Effect.scoped,
  Effect.timeoutOption(MUSE_USAGE_TIMEOUT_MS),
  Effect.map(Option.getOrUndefined),
  Effect.orElseSucceed(() => undefined),
);

/** The later of two readings by when Muse took them; a tie goes to the incoming one. */
const newer = (
  current: ServerProviderUsageLimits | undefined,
  incoming: ServerProviderUsageLimits | undefined,
) =>
  !incoming || (current && Date.parse(current.checkedAt) > Date.parse(incoming.checkedAt))
    ? current
    : incoming;

/**
 * Keeps Muse's newest reading. A status check runs `muse usage` on a version that has it,
 * only with the instance's usage access (`usageAccess`; none given is not allowed), and returns
 * the newer of that and the session's latest reading; an older live reading doesn't replace a
 * newer one. Without access, a session's own reading still shows, and before one, Limits asks
 * for access. Muse names no account, so a
 * `muse login` to another account shows the old account's reading until the next one.
 */
export const makeMuseLiveUsageLimits = Effect.fn("makeMuseLiveUsageLimits")(function* (
  options: MuseUsageCommandOptions & { readonly usageAccess?: Effect.Effect<boolean> | undefined },
) {
  const latest = yield* Ref.make<ServerProviderUsageLimits | undefined>(undefined);
  return {
    withLatest: Effect.fn("MuseLiveUsageLimits.withLatest")(function* (snapshot: ServerProvider) {
      const allowed = options.usageAccess === undefined ? false : yield* options.usageAccess;
      const probed = allowed && hasMuseUsageCommand(snapshot.version) ? yield* readMuseUsage(options) : undefined;
      const usageLimits = yield* Ref.updateAndGet(latest, (current) => newer(current, probed));
      if (usageLimits) return { ...snapshot, usageLimits };
      return allowed || !hasMuseUsageCommand(snapshot.version) ? snapshot : { ...snapshot, usageLimits: yield* needsUsageAccessLimits };
    }),
    publish:
      (apply: ManagedServerProvider["applyUsageLimits"]): ManagedServerProvider["applyUsageLimits"] =>
      (update) =>
        Ref.modify(latest, (current) => {
          const next = newer(current, makeUsageLimits(update));
          return [next !== current, next] as const;
        }).pipe(Effect.flatMap((isNewer) => (isNewer ? apply(update) : Effect.void))),
  };
});
