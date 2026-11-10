// Muse's model catalog, kept between status checks (rules provider/muse-catalog-*).
// Upstream reads the catalog on every status check (every 5 minutes) by starting a
// whole `muse serve`, and each start leaves a trace file in Muse's data folder that Muse
// never deletes. The catalog changes with Muse itself, not from one check to the next,
// so a check reuses the last one it read while the same Muse, at the same version, runs with the same
// settings and environment, for up to MUSE_CATALOG_MAX_AGE_MS.
import type { ServerProviderModel } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

// Long enough that a day's use starts a few hosts instead of hundreds; short enough that
// a model Meta adds or retires without a new Muse shows up the same day. A restart, an
// update or a settings change reads the catalog again sooner.
export const MUSE_CATALOG_MAX_AGE_MS = 6 * 60 * 60 * 1000;

type Models = ReadonlyArray<ServerProviderModel>;

/** What a catalog read depends on. The binary path is the only setting discovery uses. */
export interface MuseCatalogKey {
  readonly binaryPath: string;
  /** Muse's `--version` output, which names its build. */
  readonly version: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
}

export type MuseCatalogCache = <E, R>(
  key: MuseCatalogKey,
  discover: Effect.Effect<Option.Option<Models>, E, R>,
) => Effect.Effect<Option.Option<Models>, E, R>;

/** One instance's last catalog: reused while its key matches and it is young enough. */
export const makeMuseCatalogCache: Effect.Effect<MuseCatalogCache> = Effect.gen(function* () {
  const last = yield* Ref.make<{ readonly key: string; readonly at: number; readonly models: Models } | undefined>(
    undefined,
  );
  return (key, discover) => {
    // Strings only, so this never throws.
    const id = JSON.stringify([key.binaryPath, key.version, key.environment, key.cwd ?? null]);
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const kept = yield* Ref.get(last);
      if (kept?.key === id && now - kept.at < MUSE_CATALOG_MAX_AGE_MS) return Option.some(kept.models);
      // Only a catalog with models is kept: a failure, a timeout or an empty one is read again next time.
      yield* Ref.set(last, undefined);
      const found = yield* discover;
      if (Option.isSome(found) && found.value.length > 0) yield* Ref.set(last, { key: id, at: now, models: found.value });
      return found;
    });
  };
});
