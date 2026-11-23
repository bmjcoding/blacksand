// Copied to packages/provider-core/src/server/ in a stripped upstream checkout and run there
// (rules provider/release-age-file, provider/updates-minimum-age, provider/updates-exact-version,
// provider/updates-manual-reason, provider/pinned-versions). Since the provider lane the server's
// version check is the pin, and asks nothing. newestSettledVersion is what an npm install under
// --before would take; the server no longer calls it, and other tests use it to stand for the
// version the evaluator would pin.
// Ages are in thirds of the 24-hour minimum (8 hours each): 3 is exactly old enough, as 3 days
// was before the one rule for waiting, so every case keeps its meaning.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { BLACKSAND_PROVIDER_PINS, MIN_RELEASE_AGE_MINUTES, newestSettledVersion, releaseAgeCutoff, satisfiesEngine } from "./blacksandReleaseAge.ts";
import {
  createProviderVersionAdvisory,
  makeProviderMaintenanceCapabilities,
  resolveLatestProviderUpdateAction,
  resolveLatestProviderVersion,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "./maintenanceResolver.ts";
import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

const NOW = Date.parse("2026-10-30T12:00:00Z");
const NODE = { node: "v20.11.1", npm: null };
/** A third of the minimum release age: 3 of these are exactly 24 hours. */
const UNIT = 28_800_000;
const daysAgo = (units: number) => new Date(NOW - units * UNIT).toISOString();
type Release = { readonly age: number; readonly deprecated?: unknown; readonly engines?: unknown };
const doc = (latest: string, releases: Record<string, number | Release>) => {
  const entries = Object.entries(releases).map(([v, r]) => [v, typeof r === "number" ? { age: r } : r] as const);
  return {
    "dist-tags": { latest },
    versions: Object.fromEntries(entries.map(([v, { age: _, ...manifest }]) => [v, { name: "pkg", version: v, ...manifest }])),
    time: { created: daysAgo(400), modified: daysAgo(0), ...Object.fromEntries(entries.map(([v, { age }]) => [v, daysAgo(age)])) },
  };
};
const pick = (latest: string, releases: Record<string, number | Release>) => newestSettledVersion(doc(latest, releases), NOW, NODE);
const codex = (updateExecutable: string, updateArgs: ReadonlyArray<string>, updateLockKey: string) =>
  makeProviderMaintenanceCapabilities({ provider: ProviderDriverKind.make("codex"), packageName: "@openai/codex", updateExecutable, updateArgs, updateLockKey });

describe("blacksand release age", () => {
  it("cuts off 24 hours back, in whole seconds", () => {
    expect(releaseAgeCutoff(NOW)).toBe("2026-10-29T12:00:00Z");
    expect(MIN_RELEASE_AGE_MINUTES).toBe(1440);
  });
  it("takes the latest tag once it is 24 hours old, deprecated or not, as npm does", () => {
    expect(pick("2.1.0", { "2.0.0": 30, "2.1.0": 3 })).toBe("2.1.0");
    expect(pick("2.1.0", { "2.0.0": 30, "2.1.0": { age: 5, deprecated: "use 2.2" } })).toBe("2.1.0");
  });
  it("falls back to the best older release while the tag is young, never past it", () => {
    expect(pick("2.1.0", { "2.0.0": 30, "2.0.5": 5, "2.1.0": 1, "2.1.0-beta.1": 10 })).toBe("2.0.5");
    expect(pick("2.0.5", { "2.0.4": 20, "2.0.5": 1, "3.0.0": 9 })).toBe("2.0.4");
  });
  it("reads hyphenated prereleases and build metadata as SemVer does", () => {
    // npm installs .2 here; a split on "-" picked .1.
    expect(pick("1.0.0-alpha-preview.3", { "1.0.0-alpha-preview.1": 10, "1.0.0-alpha-preview.2": 5, "1.0.0-alpha-preview.3": 1 })).toBe(
      "1.0.0-alpha-preview.2",
    );
    expect(pick("1.0.0-rc.3", { "0.9.0": 50, "1.0.0-rc.2": 7, "1.0.0-rc.3": 1, "0.9.1-beta": 9 })).toBe("1.0.0-rc.2");
    expect(pick("2.0.0", { "1.5.0+build.7": 9, "1.4.0": 20, "2.0.0": 1 })).toBe("1.5.0+build.7");
    expect(pick("1.0.0-rc.10", { "1.0.0-rc.9": 9, "1.0.0-rc.10": 1, "1.0.0-rc.1-0": 8 })).toBe("1.0.0-rc.9");
  });
  it("prefers live, engine-compatible releases the way npm-pick-manifest sorts them", () => {
    // An empty deprecation message clears it.
    expect(pick("1.3.0", { "1.1.0": 20, "1.2.0": { age: 10, deprecated: "" }, "1.3.0": 1 })).toBe("1.2.0");
    expect(pick("1.3.0", { "1.1.0": 20, "1.2.0": { age: 10, deprecated: "broken" }, "1.3.0": 1 })).toBe("1.1.0");
    expect(pick("1.3.0", { "1.1.0": 20, "1.2.0": { age: 10, engines: { node: ">=22" } }, "1.3.0": 1 })).toBe("1.1.0");
    // Fitting the engine outranks not being deprecated (npm-pick-manifest picks 1.1.0 here too).
    expect(pick("1.3.0", { "1.1.0": { age: 20, deprecated: "x" }, "1.2.0": { age: 10, engines: { node: ">=22" } }, "1.3.0": 1 })).toBe("1.1.0");
    expect(pick("1.3.0", { "1.1.0": 20, "1.2.0": { age: 10, engines: "node >= 0.6" }, "1.3.0": 1 })).toBe("1.2.0");
  });
  it("checks engines with node-semver's range grammar", () => {
    expect(satisfiesEngine("v20.11.1", "^18.17.0 || >=20.5.0")).toBe(true);
    expect(satisfiesEngine("v20.11.1", ">=14.17 <15 || >=16")).toBe(true);
    expect(satisfiesEngine("v20.11.1", "18.x || 22.x")).toBe(false);
    expect(satisfiesEngine("v20.11.1", "16 - 20")).toBe(true);
    expect(satisfiesEngine("v20.11.1", ">= 20.12")).toBe(false);
    expect(satisfiesEngine("v20.11.1", "not a range")).toBe(false);
    expect(satisfiesEngine("v20.11.1", 20)).toBe(false);
  });
  it("reports nothing when nothing qualifies, the tag has no valid publish time, or the document is malformed", () => {
    expect(pick("1.0.0", { "1.0.0": 1 })).toBeNull();
    const undated = doc("1.1.0", { "1.0.0": 30 });
    expect(newestSettledVersion({ ...undated, versions: { ...undated.versions, "1.1.0": {} } }, NOW, NODE)).toBeNull();
    expect(newestSettledVersion({ ...undated, versions: { ...undated.versions, "1.1.0": {} }, time: { ...undated.time, "1.1.0": "soon" } }, NOW, NODE)).toBeNull();
    expect(newestSettledVersion({ version: "1.0.0" }, NOW)).toBeNull();
    expect(newestSettledVersion(null, NOW)).toBeNull();
  });
  it("installs exactly the version the check reported with npm and pnpm, prereleases included", () => {
    const before = `--before=${releaseAgeCutoff(NOW)}`;
    const npm = codex("npm", ["install", "-g", before, "@openai/codex@latest"], "npm-global:/usr/local");
    expect(resolveLatestProviderUpdateAction(npm, "1.2.3")?.args).toEqual(["install", "-g", before, "@openai/codex@1.2.3"]);
    expect(resolveLatestProviderUpdateAction(npm, "1.3.0-rc.2")?.args.at(-1)).toBe("@openai/codex@1.3.0-rc.2");
    const pnpm = codex("pnpm", ["add", "-g", `--config.minimum-release-age=${MIN_RELEASE_AGE_MINUTES}`, "@openai/codex@latest"], "pnpm-global");
    expect(resolveLatestProviderUpdateAction(pnpm, "1.3.0-rc.2")?.args.at(-1)).toBe("@openai/codex@1.3.0-rc.2");
    // No version reported, or one that isn't exact: nothing, never `@latest`.
    for (const version of [null, "latest", "^1.2.3"]) {
      expect(resolveLatestProviderUpdateAction(npm, version)).toBeNull();
      expect(resolveLatestProviderUpdateAction(pnpm, version)).toBeNull();
    }
    expect(createProviderVersionAdvisory({ driver: ProviderDriverKind.make("codex"), currentVersion: "1.0.0", latestVersion: "1.2.3", maintenanceCapabilities: npm }).updateCommand).toContain("@openai/codex@1.2.3");
  });
  // A native Claude Code install, with its channel lookup as upstream makes it.
  const nativeDocument = () => {
    const now = Date.now();
    return {
      "dist-tags": { latest: "2.1.318" },
      versions: { "2.1.309": {}, "2.1.311": {}, "2.1.316": {}, "2.1.318": {} },
      time: Object.fromEntries(
        [["2.1.309", 12], ["2.1.311", 1], ["2.1.316", 4], ["2.1.318", 1]].map(([v, units]) => [v, new Date(now - Number(units) * UNIT).toISOString()]),
      ),
    };
  };
  const nativeClaude = (lookupLatestVersion: Effect.Effect<string | null>) =>
    makeProviderMaintenanceCapabilities({
      provider: ProviderDriverKind.make("claudeAgent"),
      packageName: "@anthropic-ai/claude-code",
      updateExecutable: "/Users/me/.local/bin/claude",
      updateArgs: ["update"],
      updateLockKey: "claudeAgent-native",
      latestVersion: null,
      lookupLatestVersion,
    });
  it.effect("the server's version check is the version pin.json pins, and asks no registry or channel", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const client = HttpClient.make((request) => {
        requested.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(nativeDocument()), { status: 200 })));
      });
      const pins = BLACKSAND_PROVIDER_PINS as Record<string, string>;
      const resolve = (capabilities: Parameters<typeof resolveLatestProviderVersion>[0]) =>
        resolveLatestProviderVersion(capabilities).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.provide(ProviderLatestVersions.layer));
      const npm = codex("npm", ["install", "-g", "@openai/codex@latest"], "npm-global:/usr/local");
      const native = nativeClaude(Effect.sync(() => (requested.push("channel"), "2.1.318")));
      try {
        pins["@openai/codex"] = "0.1.0";
        pins["@anthropic-ai/claude-code"] = "2.1.311";
        expect(yield* resolve(npm)).toBe("0.1.0");
        expect(yield* resolve(native)).toBe("2.1.311");
        expect(resolveLatestProviderUpdateAction(native, "2.1.311")?.args).toEqual(["install", "2.1.311"]);
        // Not pinned: no version, so nothing is offered or installed.
        delete pins["@openai/codex"];
        expect(yield* resolve(npm)).toBeNull();
        expect(requested).toEqual([]);
      } finally {
        delete pins["@openai/codex"];
        delete pins["@anthropic-ai/claude-code"];
      }
    }),
  );
});

it.layer(NodeServices.layer)("blacksand installers without a minimum age", (it) => {
  const definition = { provider: ProviderDriverKind.make("codex"), npmPackageName: "@openai/codex", nativeUpdate: null };
  const at = (resolved: string, real = resolved) =>
    resolvePackageManagedProviderMaintenance(definition, { binaryPath: "codex", resolvedCommandPath: resolved, realCommandPath: real, env: {}, platform: "darwin" });

  it.effect("gives bun, yarn, Vite+ and Volta installs no gated update, saying why, and keeps their own for Update to latest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const volta = yield* fs.makeTempDirectoryScoped({ prefix: "t3b-volta-" });
      yield* fs.makeDirectory(`${volta}/tools/image/packages/@openai/codex`, { recursive: true });
      const installs = [
        ["bun", yield* at("/Users/me/.bun/bin/codex"), "bun i -g @openai/codex@latest"],
        ["yarn", yield* at("/Users/me/.config/yarn/global/node_modules/@openai/codex/bin/codex.js"), "yarn global add @openai/codex@latest"],
        ["Vite+", yield* at("/Users/me/.vite-plus/bin/codex"), "vp i -g @openai/codex"],
        ["Volta", yield* at(`${volta}/bin/codex`, `${volta}/bin/volta-shim`), "volta install @openai/codex@latest"],
      ] as const;
      for (const [installer, capabilities, latest] of installs) {
        expect(capabilities.update).toBeNull();
        expect(capabilities.manualReason).toContain(`installed with ${installer}`);
        const advisory = createProviderVersionAdvisory({
          driver: ProviderDriverKind.make("codex"),
          currentVersion: "1.0.0",
          latestVersion: "1.2.0",
          maintenanceCapabilities: capabilities,
        });
        expect(advisory).toMatchObject({ status: "behind_latest", canUpdate: false, canInstallVersion: false, canUpdateToLatest: true, updateCommand: null });
        expect(advisory.message).toBe(`Version 1.2.0 is out. ${capabilities.manualReason}`);
        expect(advisory.message).toContain("Use Update to latest to update it now, or install it with npm or pnpm to have it updated automatically.");
        // Upstream's own install, run only by Update to latest.
        expect(capabilities.latestUpdate?.command).toBe(latest);
      }
    }).pipe(Effect.scoped),
  );
  it.effect("still updates an npm global install, under --before", () =>
    Effect.gen(function* () {
      const capabilities = yield* at("/usr/local/bin/codex", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js");
      expect(capabilities.update?.lockKey).toBe("npm-global:/usr/local");
      expect(capabilities.update?.args.filter((arg) => /^--before=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(arg))).toHaveLength(1);
      expect(capabilities.manualReason).toBeUndefined();
    }),
  );
  // Upstream answers with `npm view <package>@latest` (the
  // latest tag, however young: npm view ignores --before) whenever npm is on PATH.
  it.effect("keeps its own 24-hour check with npm on PATH, never npm's latest tag", () =>
    Effect.gen(function* () {
      const npm = codex("npm", ["install", "-g", "@openai/codex@latest"], "npm-global:/usr/local");
      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect({ resolve: () => Effect.succeed(npm) });
      expect(capabilities.latestVersion).toBeUndefined();
      expect(capabilities.lookupLatestVersion).toBeUndefined();
    }),
  );
});
