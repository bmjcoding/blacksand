// Copied to apps/server/src/usage/ in a stripped upstream checkout and run there
// (rule usage/hub-vendor-accounts-off): a CLIProxyAPI hub's Antigravity, Claude, Codex and xAI
// accounts are never read, so the hub is never asked to call a vendor's internal usage API with
// an account's sign-in token as that vendor's own client, and no Codex reset credit is claimed
// through a hub: the claim is refused before the hub or ChatGPT is asked anything.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const hub = { kind: "cliproxy", url: "http://hub.test:8317", managementKey: "management-secret", enabled: true } as const;
const accounts = [
  { id: "antigravity.json", auth_index: "g", provider: "antigravity", email: "g@example.com", project_id: "project-7" },
  { id: "claude.json", auth_index: "a", provider: "claude", email: "a@example.com" },
  { id: "codex.json", auth_index: "c", provider: "codex", email: "c@example.com", id_token: { chatgpt_account_id: "account-c" } },
  { id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" },
];
const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ auth_index: Schema.optional(Schema.String), url: Schema.optional(Schema.String) })),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const recordingHub = (calls: Array<{ path: string; auth_index?: string; url?: string }>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      const body = request.body._tag === "Uint8Array" ? decodeBody(new TextDecoder().decode(request.body.body)) : {};
      calls.push({ path, ...body });
      if (path.endsWith("/auth-files")) return HttpClientResponse.fromWeb(request, Response.json({ files: accounts }));
      if (!path.endsWith("/api-call")) return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
      // Answers like a vendor would, so a read that got this far would show limits.
      const upstream = { plan_type: "pro", rate_limit: { secondary_window: { used_percent: 78, reset_at: 4070908800, limit_window_seconds: 604800 } } };
      return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: encodeJson(upstream) }));
    }),
  );

it.effect("blacksand: no hub account a vendor's own client signs in is read, and the hub calls no vendor", () =>
  Effect.gen(function* () {
    const calls: Array<{ path: string; auth_index?: string; url?: string }> = [];
    const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, recordingHub(calls)), Effect.provide(NodeCrypto.layer));
    const { accounts: read } = yield* api.readAccounts(hub);

    expect(read).toEqual([]);
    expect(calls.filter((call) => call.path.endsWith("/api-call"))).toEqual([]);
    expect(calls.filter((call) => call.url !== undefined)).toEqual([]);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provideService(HostProcess.Architecture, "x64")),
);

it.effect("blacksand: a Codex reset credit is never claimed through a hub, and nothing is asked of it", () =>
  Effect.gen(function* () {
    const calls: Array<{ path: string; auth_index?: string; url?: string }> = [];
    const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, recordingHub(calls)), Effect.provide(NodeCrypto.layer));
    const outcome = yield* api.consume(hub, "codex.json", "credit-1").pipe(Effect.result);

    expect(outcome._tag).toBe("Failure");
    expect(calls).toEqual([]);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provideService(HostProcess.Architecture, "x64")),
);
