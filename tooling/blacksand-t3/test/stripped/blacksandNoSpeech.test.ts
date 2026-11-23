// Copied to apps/server/src/ in a stripped upstream checkout and run there
// (rules speech/no-voice-api, speech/no-server, speech/no-worker-cli, speech/no-worker-main,
// speech/no-capability, speech/no-catalog-scripts, speech/no-native-packages, speech/remove):
// the server answers no voice route, has no speech worker or speech scripts, and the packager
// stages no native speech code.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import { describe, expect, it, vi } from "vite-plus/test";

import { isRuntimeExternalCliDependency, selectCliRuntimeExternalDependencies } from "../../../scripts/lib/cli-external-packages.ts";
import { makeCli } from "./binCli.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..", "..", "..");
const NATIVE_SPEECH = ["transcribe-cpp", "@transcribe-cpp/darwin-arm64-metal", "@transcribe-cpp/linux-x64-cpu-vulkan", "koffi", "@koromix/koffi-darwin-arm64"];

/** Every source file under `dir` (relative to the checkout), skipping node_modules and build output. */
function sources(dir: string): Array<string> {
  const full = NodePath.join(ROOT, dir);
  if (!NodeFS.existsSync(full)) return [];
  return NodeFS.readdirSync(full, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(?:[cm]?[jt]s|tsx|json)$/.test(name) && !/(?:^|\/)(?:node_modules|dist)\//.test(name))
    .map((name) => NodePath.join(dir, name));
}

describe("blacksand: no dictation on the server", () => {
  it("the environment HTTP API the server serves has no voice route", () => {
    const groups = Object.values(EnvironmentHttpApi.groups) as unknown as ReadonlyArray<{
      readonly identifier: string;
      readonly endpoints: Readonly<Record<string, { readonly path: string }>>;
    }>;
    expect(groups.length).toBeGreaterThan(3);
    expect(groups.map((group) => group.identifier)).not.toContain("voice");
    const paths = groups.flatMap((group) => Object.values(group.endpoints).map((endpoint) => endpoint.path));
    expect(paths.length).toBeGreaterThan(10);
    expect(paths.filter((route) => /\/voice\b|speech|transcribe|dictat/i.test(route))).toEqual([]);
  });

  it("the server wires no speech service, cloud speech, voice routes or audio stream", () => {
    expect(NodeFS.existsSync(NodePath.join(import.meta.dirname, "speech"))).toBe(false);
    const server = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "server.ts"), "utf8");
    expect(server).not.toMatch(/speech/i);
    expect(server).toMatch(/HttpApiBuilder\.layer\(EnvironmentHttpApi\)/);
    const environment = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "environment", "ServerEnvironment.ts"), "utf8");
    expect(environment).not.toMatch(/voiceTranscription|speech/i);
  });

  it("has no speech worker command, and the CLI's fast path doesn't start one", async () => {
    const printed: Array<string> = [];
    for (const method of ["log", "info", "error", "warn"] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: Array<unknown>) => void printed.push(parts.map(String).join(" ")));
    }
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => (printed.push(String(chunk)), true));
    }
    const exit = await Effect.runPromise(
      Command.runWith(makeCli({ cloudEnabled: false }), { version: "0.0.0" })(["__speech-worker", "discover"]).pipe(
        // The runtime binCli.ts gives its commands.
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
        Effect.exit,
      ),
    );
    vi.restoreAllMocks();
    // Not a command: the root reads it as its argument, and refuses the one after it.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) printed.push(String(Cause.squash(exit.cause)));
    const out = printed.join("\n");
    expect(out).toMatch(/Unexpected positional argument: \\?"discover\\?"/);
    expect(out).not.toMatch(/__speech-worker|speech worker|Unknown speech/i);
    const binMain = NodePath.join(import.meta.dirname, "binMain.ts");
    if (NodeFS.existsSync(binMain)) expect(NodeFS.readFileSync(binMain, "utf8")).not.toMatch(/__speech-worker|speech\//);
  });

  it("the packager stages no native speech package, even though the server's manifest may still list one", () => {
    for (const name of NATIVE_SPEECH) expect(isRuntimeExternalCliDependency(name), name).toBe(false);
    const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "package.json"), "utf8")) as {
      readonly dependencies: Record<string, string>;
    };
    const staged = Object.keys(selectCliRuntimeExternalDependencies(manifest.dependencies));
    // Nor scripts that run the deleted speech catalog.
    const { scripts } = manifest as unknown as { readonly scripts: Record<string, string> };
    expect(Object.keys(scripts)).toContain("test");
    expect(Object.entries(scripts).filter(([name, script]) => /speech/i.test(name) || /speech/i.test(script))).toEqual([]);
    expect(staged).toContain("node-pty");
    expect(staged.filter((name) => NATIVE_SPEECH.some((native) => name === native || name.startsWith("@transcribe-cpp/") || name.startsWith("@koromix/")))).toEqual([]);
  });

  it("nothing in the app's source imports native speech code or names its worker", () => {
    const roots = ["apps/server/src", "apps/web/src", "apps/desktop/src", ...NodeFS.readdirSync(NodePath.join(ROOT, "packages")).map((name) => `packages/${name}/src`)];
    const files = roots.flatMap(sources).filter((file) => !/\.test\.|\/(?:testkit|fixtures|testing)\//.test(file));
    expect(files.length).toBeGreaterThan(500);
    const offending = files.filter((file) => {
      const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
      return /["'](?:transcribe-cpp|koffi|@transcribe-cpp\/[^"']*|@koromix\/[^"']*)["']|__speech-worker/.test(text);
    });
    expect(offending).toEqual([]);
  });
});
