// Copied to packages/source-control-core/src/server/ in a stripped upstream checkout and run there
// (rules source-control/offline-tanstack-discovery and -none-left). TanStack Source discovery in an
// unrelated checkout sends nothing: not from the server (the API stand-in, fetch and node:https are
// all recorded), and not from a child process (a `src` on PATH records every run, and the source
// control host records every command it is asked to run). Cases: SRC_TOKEN, a login the `src` CLI
// stored, and the Source host turned off in Settings.
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as SourceControlHost from "./SourceControlHost.ts";

const TANSTACK = new URL("../../../source-control-tanstack-source/src/server/", import.meta.url);
const https = createRequire(import.meta.url)("node:https") as typeof import("node:https");
const http = createRequire(import.meta.url)("node:http") as typeof import("node:http");

/** Every attempt, by where it came from. */
const attempts: Array<string> = [];
let home: string;
let ran: string;
const original = { fetch: globalThis.fetch, https: https.request, http: http.request };

beforeEach(() => {
  attempts.length = 0;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-tanstack-"));
  ran = path.join(home, "src-ran");
  // A `src` that records any run: discovery must find it on PATH without starting it.
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, "bin", "src"), `#!/bin/sh\necho "$@" >> '${ran}'\n`, { mode: 0o755 });
  globalThis.fetch = (async (input: unknown) => {
    attempts.push(`server fetch ${String(input)}`);
    throw new Error("no network in this test");
  }) as typeof fetch;
  https.request = ((...args: Array<unknown>) => {
    attempts.push(`server https ${String(args[0])}`);
    throw new Error("no network in this test");
  }) as typeof https.request;
  http.request = ((...args: Array<unknown>) => {
    attempts.push(`server http ${String(args[0])}`);
    throw new Error("no network in this test");
  }) as typeof http.request;
});

afterEach(() => {
  globalThis.fetch = original.fetch;
  https.request = original.https;
  http.request = original.http;
  fs.rmSync(home, { recursive: true, force: true });
});

const discover = async (input: { readonly env: NodeJS.ProcessEnv; readonly hostsFile?: unknown; readonly sourceControlHosts?: unknown }) => {
  const Provider = await import(/* @vite-ignore */ new URL("TanStackSourceSourceControlProvider.ts", TANSTACK).href);
  const Api = await import(/* @vite-ignore */ new URL("TanStackSourceApi.ts", TANSTACK).href);
  if (input.hostsFile !== undefined) {
    fs.mkdirSync(path.join(home, "config", "src"), { recursive: true });
    fs.writeFileSync(path.join(home, "config", "src", "hosts.json"), JSON.stringify(input.hostsFile));
  }
  const host = {
    settings: { getWithSecrets: () => Effect.succeed({ sourceControlHosts: input.sourceControlHosts ?? {}, secretProviders: {} }) },
    process: {
      run: (run: { readonly command: string; readonly args: ReadonlyArray<string> }) =>
        Effect.sync(() => {
          attempts.push(`child ${[run.command, ...run.args].join(" ")}`);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
    },
  } as unknown as SourceControlHost.SourceControlHost["Service"];
  const api = {
    request: (request: { readonly host: string; readonly path: string }) =>
      Effect.sync(() => {
        attempts.push(`server api ${request.host}${request.path}`);
        return JSON.stringify({ username: "fixture" });
      }),
  };
  // Only reads, of real files.
  const fileSystem = {
    readFileString: (file: string) => Effect.try({ try: () => fs.readFileSync(file, "utf8"), catch: (cause) => cause }),
  } as unknown as FileSystem.FileSystem;
  const env = { PATH: path.join(home, "bin"), HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), ...input.env };
  const item = await Effect.runPromise(
    Effect.gen(function* () {
      const discovery = yield* Provider.makeDiscovery;
      const found = yield* discovery.probe(path.join(home, "unrelated-checkout"));
      // A forked request would have gone out by now.
      yield* Effect.sleep("100 millis");
      return found;
    }).pipe(
      Effect.provideService(SourceControlHost.SourceControlHost, host),
      Effect.provideService(Api.TanStackSourceApi, api as never),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.Platform, "linux"),
    ) as Effect.Effect<{ status: string; auth: { status: string; account: Option.Option<string>; detail: Option.Option<string>; accounts?: ReadonlyArray<{ account: string }> } }>,
  );
  return { item, ranSrc: fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "" };
};

describe("TanStack Source discovery sends nothing", () => {
  it("reads SRC_TOKEN as signed in, without asking anyone who it is", async () => {
    const { item, ranSrc } = await discover({ env: { SRC_TOKEN: "fixture-token" } });
    expect(item.status).toBe("available");
    expect(item.auth.status).toBe("authenticated");
    // No account name: nobody asked the API for one.
    expect(Option.isNone(item.auth.account)).toBe(true);
    expect(attempts).toEqual([]);
    expect(ranSrc).toBe("");
  });

  it("reads a login the src CLI stored from its hosts file, without running the CLI", async () => {
    const { item, ranSrc } = await discover({
      env: {},
      hostsFile: {
        "source.tanstack.com": { user: "fixture-user", token: "tsp_fixture", gitProtocol: "https", source: "device", users: { other: { token: "tsp_other", source: "token" } } },
        "other.example.invalid": { user: "elsewhere", token: "tsp_elsewhere", gitProtocol: "https", source: "token" },
      },
    });
    expect(item.status).toBe("available");
    expect(item.auth.status).toBe("authenticated");
    expect(Option.getOrNull(item.auth.account)).toBe("fixture-user");
    expect(attempts).toEqual([]);
    expect(ranSrc).toBe("");
  });

  it("asks nothing when the Source host is turned off, with a token and a stored login both there", async () => {
    const { item, ranSrc } = await discover({
      env: { SRC_TOKEN: "fixture-token" },
      hostsFile: { "source.tanstack.com": { user: "fixture-user", token: "tsp_fixture", gitProtocol: "https", source: "device" } },
      sourceControlHosts: { "tanstack-source": { hosts: { "source.tanstack.com": { enabled: false } } } },
    });
    expect(item.auth.status).toBe("unauthenticated");
    expect(Option.getOrNull(item.auth.detail)).toMatch(/turned off/);
    expect(attempts).toEqual([]);
    expect(ranSrc).toBe("");
  });

  it("finds no CLI and no login offline, and still asks nothing", async () => {
    fs.rmSync(path.join(home, "bin", "src"));
    const { item } = await discover({ env: {} });
    expect(item.status).toBe("missing");
    expect(attempts).toEqual([]);
  });
});
