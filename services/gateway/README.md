# The Blacksand gateway

One HTTP service that stands between agents and the tools and models they use. An agent
behind it holds a short-lived token for the gateway and nothing else: no model provider
key, no tools server credential.

The gateway:

- **holds the model provider key** and adds it to each model request it allows, so no agent
  holds it;
- **verifies a run token** on every tool and model call, signed by whoever admitted the work;
- **enforces the caller's policy:** which tools and models a run may use, and how many calls
  it may make;
- **has a Kill Switch:** one call ends a session's or a run's access, including calls already
  in flight, and the kill survives a restart;
- **keeps an audit and a usage count** per session, which the caller reads over its control
  plane.

This page is the gateway's contract for any caller. The tests in [`test/`](test) hold the
gateway to it over real sockets.

## Who talks to it

| Party | What it holds | What it does |
|---|---|---|
| The caller's control plane | An Ed25519 private key, and the control token | Signs a run token for each run, publishes the public key as a JWKS document, pulls the Kill Switch, reads usage and audit |
| An agent | A run token | Calls `POST /mcp` for tools and `POST /llm/v1/language-model` for models |
| The gateway | The model provider key, the control token, and the bearer for the tools server | Checks every call against the token, the policy and the kill state, then forwards it |
| The tools server | Its own bearer, which only the gateway presents | Serves MCP revision 2026-07-28 |
| The model provider gateway | The provider account | Serves `POST /language-model`, the Vercel AI Gateway's language-model protocol |

A run token opens the data plane and nothing else. The control token opens the control plane
and is never given to an agent, so a hijacked run can't lift its own kill or read another
session's audit.

## Run it

The gateway needs Node.js 24 or later and has no dependencies. Node runs its TypeScript source
as it is.

```sh
BLACKSAND_CONTROL_TOKEN=<at least 16 characters> \
BLACKSAND_UPSTREAM_MCP_URL=http://tools.internal:4800 \
BLACKSAND_JWKS_URL=http://api.internal:4400/.well-known/jwks.json \
BLACKSAND_TOKEN_ISSUER=my-api \
BLACKSAND_POLICY_FILE=services/gateway/policy.example.json \
node services/gateway/src/main.ts
```

### As an image

```sh
docker build --platform linux/arm64 -f services/gateway/Dockerfile.gateway -t blacksand-gateway services/gateway
```

- The image runs as `10001:10001` and works with a read-only root filesystem.
- It listens on port 4700 and answers `GET /healthz`.
- It writes one path: the Kill Switch journal, `/var/lib/blacksand/kills.jsonl`. Mount a
  volume at `/var/lib/blacksand`. Kills outlast a replaced container only when that volume
  does.
- It holds no policy. `BLACKSAND_POLICY_FILE` is `/etc/blacksand/policy.json` in the image:
  mount the caller's policy there, or build an image `FROM` this one that copies it there.
  Without a policy the gateway exits at start.

### Inside another program

[The package](#the-package) exports `startBlacksandGateway`, which starts the same service in
the calling process. A test or a local stack can pass the signing authority itself in place of
a JWKS URL. The gateway then checks the authority's own issuer and audience, and doesn't start if
`tokenIssuer` or `tokenAudience` names a different one.

## Configuration

`src/main.ts` reads these variables. The gateway exits at start when a required one is missing.

| Variable | Required | What it sets |
|---|---|---|
| `BLACKSAND_CONTROL_TOKEN` | yes | The control-plane bearer. At least 16 characters. |
| `BLACKSAND_UPSTREAM_MCP_URL` | yes | The tools server, without the `/mcp` path. |
| `BLACKSAND_JWKS_URL` | yes | Where the signer publishes the keys that verify run tokens. |
| `BLACKSAND_TOKEN_ISSUER` | yes | The `iss` a run token must carry. |
| `BLACKSAND_POLICY_FILE` | yes | The path of the [policy](#policy). |
| `BLACKSAND_TOKEN_AUDIENCE` | no | The `aud` a run token must carry. Default `blacksand-mcp-gateway`. |
| `BLACKSAND_UPSTREAM_MCP_TOKEN` | no | The bearer the tools server expects from the gateway. |
| `AI_GATEWAY_API_KEY` | no | The model provider key. At least 16 characters. Without it the LLM route answers 503 `gateway_llm_unconfigured`. |
| `VERCEL_AI_GATEWAY_URL` | no | The model provider gateway. Default `https://ai-gateway.vercel.sh/v4/ai`. |
| `BLACKSAND_KILL_STATE_FILE` | no | The Kill Switch journal. Default `blacksand/kills.jsonl` under the system's temporary folder. The image sets `/var/lib/blacksand/kills.jsonl`. |
| `BLACKSAND_LLM_IDLE_TIMEOUT_MS` | no | How long a model answer may go without a byte. Default 30000. A value under 1000 is ignored. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | Where spans are [exported](#telemetry). An `https://` URL, or the gateway doesn't start. Unset or empty means no export. |
| `AWS_REGION` | no | The `cloud.region` on spans. Default `us-east-2`. |
| `PORT`, `HOST` | no | Default `4700` and `0.0.0.0`. |

## Credentials

- **Run token:** an Ed25519 JWT (`alg` `EdDSA`, with a `kid` the JWKS holds).
  - `iss` is the configured issuer and `aud` the configured audience.
  - It carries `iat`, `exp`, `sub`, `jti`, `runId`, `sessionId`, `allowedTools[]` and
    `allowedModels[]`. A token without `exp` or `iat` is refused with `jwt_missing_exp` or
    `jwt_missing_iat`, and one without any of the others with `jwt_missing_claims`. Other claims
    a signer adds are ignored.
  - `runId` is what budgets and run kills apply to. `sessionId` is what session kills, usage
    and audit are kept under. One session can have many runs.
- **Token lifetime:** `0 < exp - iat <= 600` seconds, from the token's own claims: 600 is
  accepted, 601 is not, and the verifier's clock skew adds nothing to it. Separately, `exp`
  must be in the future and `iat` at most 30 seconds ahead of the verifier's clock.
- **Keys:** the JWKS is fetched from `BLACKSAND_JWKS_URL`. A fetched document is used for
  5 minutes. When a later fetch fails, the last good document is used until it is 15 minutes
  old, and then run tokens are refused with 503 `jwks_unavailable`. A token with an unknown
  `kid` forces at most one new fetch per 30 seconds.
- **Control token:** a bearer of at least 16 characters, held by the caller's control plane
  and the gateway only.
- **Provider key:** when one is configured it is at least 16 characters. The gateway doesn't
  start with a shorter one, because it couldn't scrub it from responses without mangling
  ordinary text.
- **Browsers:** any request with an `Origin` header is refused with 403 `origin_forbidden`.

`src/ed25519-jwt.ts` is the signer's side of the run token. `createEd25519Authority` takes the
issuer, and optionally a private key in PEM form, a `kid` and an audience. It returns the JWKS
document to publish and `signCapability`, which mints one token. The signer keeps a token's
lifetime between 15 and 600 seconds (default 180), and writes `sub` as `agent:<sessionId>`
unless it is given another subject.

## Routes

| Route | Auth | Answer |
|---|---|---|
| `GET /healthz` | none | `200 {status, service, protocol, authScheme, policyId, zeroKeyAgent}` |
| `POST /mcp` | run token | MCP 2026-07-28 proxy to the tools server |
| `POST /llm/v1/language-model` | run token | The provider's response, streamed or JSON |
| `POST /control/v1/sessions/:id/kill` (body `{reason?}`) | control | `200 {ok:true, killed:true}` |
| `POST /control/v1/sessions/:id/restore` | control | `200 {ok:true, killed:false}` |
| `POST /control/v1/runs/:id/kill` (body `{sessionId?, reason?}`) | control | `200 {ok:true, killed:true}` |
| `GET /control/v1/sessions/:id/status` | control | `200 {killed, killedRuns[]}` |
| `GET /control/v1/sessions/:id/usage` | control | `200 {sessionId, models:[{model, calls, unmeteredCalls, inputTokens, outputTokens}]}` |
| `GET /control/v1/audit?sessionId=` | control | That session's [audit](#usage-and-audit); `400 session_required` without the parameter |

A session or run id is 1 to 120 characters from `A-Z a-z 0-9 . _ : -`.

## Refusals

The body is `{"error":{"code","message"}}`, and every refusal the gateway writes carries the
header `x-blacksand-refusal: <code>`. An upstream's own error is passed on without that header,
so a caller can tell the two apart. MCP protocol errors use a JSON-RPC body instead, with
`x-blacksand-refusal` set to `mcp_invalid_request` or `mcp_method_not_found`.

| Status | `error.code` |
|---|---|
| 401 | `missing_bearer_jwt`, `malformed_jwt`, `invalid_jwt_json`, `unsupported_jwt_alg`, `missing_jwt_kid`, `unknown_jwt_kid`, `invalid_jwt_signature`, `jwt_missing_exp`, `jwt_missing_iat`, `jwt_expired`, `jwt_not_yet_valid`, `jwt_lifetime_invalid`, `jwt_audience_mismatch`, `jwt_issuer_mismatch`, `jwt_missing_claims`, `invalid_jwt` (any other verification failure); `unauthorized` (control) |
| 403 | `run_killed`, `tool_denied`, `model_denied`, `provider_tool_denied`, `origin_forbidden` |
| 400 | `model_required`, `model_mismatch`, `max_output_tokens_invalid`, `body_field_denied`, `provider_options_denied`, `invalid_json`, `invalid_id`, `session_required` |
| 400 or 404, JSON-RPC body | `-32020`, `-32022`, `-32602`, `-32600`, `-32700` (400); `-32601` (404) |
| 429 | `tool_rate_limit`, `llm_rate_limit` |
| 404, 405, 413 | `not_found`, `method_not_allowed`, `payload_too_large` |
| 502, 504 | `upstream_unavailable`, `upstream_response_too_large`, `upstream_timeout` |
| 503 | `jwks_unavailable`, `gateway_llm_unconfigured` |
| 500 | `kill_not_durable`, `restore_failed`, `internal_error` |

## Policy

The policy is the caller's file: it names the caller's tools and the limits the caller wants.
[policy.example.json](policy.example.json) shows its shape.

```json
{
  "policyId": "example-readonly",
  "maxCallsPerRun": 24,
  "maxLlmCallsPerRun": 12,
  "maxOutputTokensPerCall": 16384,
  "allowedModels": ["anthropic/claude-sonnet-5.5"],
  "tools": {
    "search_documents": { "effect": "allow", "risk": "low" },
    "delete_document": { "effect": "deny", "risk": "critical" }
  }
}
```

- **One file, and no other.** The gateway reads the file `BLACKSAND_POLICY_FILE` names. If it
  can't be read, or lacks `policyId`, a limit, `allowedModels` or `tools`, the gateway doesn't
  start. No built-in policy is used in its place.
- **Other fields are ignored.** A tool's `displayName` and `description`, a `version`, and
  anything else the caller keeps in the file are for the caller's own readers. The policy
  doesn't name who signs tokens: that is the gateway's configuration. A policy with an `auth`
  block stops the gateway at start, so an issuer or audience written there is never silently
  ignored.
- **A tool call needs both** `effect: allow` in the policy and the tool's name in the token's
  `allowedTools`. Anything else is 403 `tool_denied`. A tool the policy denies by name is
  refused with `Blacksand policy denied high-risk tool "<name>" (<risk>)`, and any other with
  `Tool "<name>" is not in this run's allowed tools`.
- **A model call needs** the model in the `ai-language-model-id` header to be in the policy's
  `allowedModels` and in the token's. A `model` in the body must equal the header.
- **Per run:** `maxCallsPerRun` requests to `/mcp` (any method, well formed or not, allowed or
  refused) and `maxLlmCallsPerRun` model calls. These limits hold for the life of one gateway
  process. The counters are in memory, so a restart gives a run whose token is still valid
  (600 seconds at most) a fresh allowance.
- **Per model call:** `maxOutputTokens` is required in the body and may be at most
  `maxOutputTokensPerCall`.

### What goes to the model provider

The request body goes upstream byte for byte, so all of it is checked, and anything outside
these rules is refused, not dropped.

- Top-level fields may only be `model`, `prompt`, `tools`, `toolChoice`, `maxOutputTokens`,
  `temperature`, `topP`, `topK`, `presencePenalty`, `frequencyPenalty`, `stopSequences`, `seed`
  and `includeRawChunks` (400 `body_field_denied` otherwise). This check comes first, so a
  top-level `providerOptions`, or a top-level `headers` as some SDK calls add, is
  `body_field_denied`.
- No non-empty `providerOptions` nested anywhere inside those fields (400
  `provider_options_denied`): no fallback models, routing or keys. A body nested more than 64
  levels deep is refused with the same code, since it can't be checked.
- `tools` are function tools the caller executes itself, 64 at most. A tool the provider would
  execute (`type: "provider"`) is refused (403 `provider_tool_denied`), because it would run
  outside the tool policy, its budget and its audit.
- A request body is 1 MiB at most, and 256,000 bytes on `/mcp` (413 `payload_too_large`).
- Headers forwarded from the caller, when well formed: `accept`, `ai-language-model-id` (after
  the model check), `ai-language-model-specification-version`, `ai-language-model-streaming`
  and `ai-gateway-protocol-version`. Headers the gateway writes: `content-type:
  application/json`, `authorization` (its own key), `ai-gateway-auth-method: api-key` and its
  own `user-agent`. Nothing else the caller sent goes upstream.

### What goes to the tools server

- Headers forwarded from the caller: `Mcp-Name` and any `Mcp-Param-*`. Headers the gateway
  writes: `content-type`, `accept`, `accept-encoding: identity`, `MCP-Protocol-Version`,
  `Mcp-Method` (the validated method), `traceparent` (the caller's trace id under a new span
  id) and `authorization` (the tools server's bearer, never the run token).
- The tools server has 8 seconds to answer (504 `upstream_timeout`).
- Its answer is read up to 1 MiB of decoded body, after any content encoding is undone; the
  gateway asks for none. A longer one is refused while it arrives (502
  `upstream_response_too_large`) and its connection dropped. No more than the limit and one
  chunk is held.
- Its status and body are passed on as they are, as `application/json` or `text/event-stream`.

## MCP (revision 2026-07-28)

The gateway forwards `tools/call`, `tools/list` and `server/discover`, and holds every request
to the revision's rules before it forwards anything.

- `MCP-Protocol-Version` and `Mcp-Method` headers are required on every request, and
  `Mcp-Name` on `tools/call` and `prompts/get` (mirroring `params.name`) and on
  `resources/read` (mirroring `params.uri`). A missing or mismatched value is 400 with
  `-32020`, checked before the method is dispatched.
- An `Mcp-Name` that starts with `=?base64?` and ends with `?=` is in the Base64 sentinel form,
  whatever lies between. It must then be canonical Base64 of valid UTF-8, or it is refused the
  same way. It decodes to every code point as sent (a leading U+FEFF is kept). A client encodes
  any name that isn't header-safe, or that itself starts and ends like the sentinel form.
- `_meta` must carry the protocol version and the client capabilities (400, `-32602`).
- An unsupported version is 400 `-32022` with `data.supported`. An unknown method is 404
  `-32601`. A batch or a notification is 400 `-32600`. A body that isn't JSON is 400 `-32700`.
- `GET` and `DELETE` are 405. `initialize` is refused: this revision has no handshake.

## Kill semantics

- A session kill refuses every call of that session, new or in flight, until the session is
  restored. A run kill is permanent for that run.
- New calls are refused with 403 `run_killed`. A call in flight ends at once: 403 `run_killed`
  if its status line hasn't been sent, a broken connection if it has (a stream already open
  can't be given a status). The LLM route sends its status line only with the first byte it
  passes on, so a kill that lands while the provider is answering, but before any byte reached
  the caller, is still a 403.
- A kill or a restore is durable before its 200 is sent, and has one commit point. The gateway
  writes the kills in force to a replacement journal file in full, syncs it, and renames it
  over the journal (`BLACKSAND_KILL_STATE_FILE`). Before the rename the journal is untouched, so
  after a restart it holds exactly what the 200s said and nothing a 500 attempted. This
  survives a process restart. Surviving a replaced container needs a volume that outlives it.
- When the change can't be made durable, the two commands fail in the direction of refusing
  calls:
  - a **kill** is applied in the running process anyway and answers 500 `kill_not_durable`. It
    may be in force now and gone after a restart, so the caller reads `status` and treats the
    kill as not confirmed;
  - a **restore** isn't applied and answers 500 `restore_failed`. The session is still killed.
- A journal that can't be read in full stops the gateway from starting. A damaged record is
  never skipped, since the kill it held would be lifted. Only a torn last record, one without
  its line end, is dropped.
- At start, a run kill older than 24 hours and a session kill older than 30 days are dropped
  from the journal.
- A run kill sent without a `sessionId` is recorded in the audit of the session the run's last
  token named, when the gateway has seen one.

## Responses

- Literal echoes of the provider key are replaced with `[REDACTED_BY_BLACKSAND_GATEWAY]` across
  chunk boundaries, in a model answer's body and forwarded content type, and in a tools
  server's answer. This covers the key as written, not encoded or transformed forms of it, and
  no other credential takes part in response processing.
- The scrubber holds back the key's length less one character until more text or the end of
  the stream arrives. Whether the held text matches part of the key changes neither how much is
  released nor when. The holdback's length follows from the key's length, which is therefore
  not hidden from a caller. One more character is held when the cut would fall inside a
  surrogate pair, so no character is split.
- Of the provider's headers only the content type is forwarded.
- A model provider silent for 30 seconds ends the call. Until the first byte has been passed
  on, a silent provider is answered with 504 `upstream_timeout` and one that breaks off with
  502 `upstream_unavailable`. After it, the connection is broken.

## Usage and audit

Both are kept per session, in the gateway's memory, since it started. A restart empties them,
and the gateway keeps the 2,000 sessions used most recently.

- **Usage** (`GET /control/v1/sessions/:id/usage`) is read from the provider's own figures as
  each answer passes through: the `finish` part of an event stream, or the `usage` member of a
  JSON answer. `calls` counts the calls the provider answered with a 2xx. `unmeteredCalls`
  counts those whose usage never arrived, such as a stream cut before its end, so the token
  figures are a lower bound by that many calls.
- **Audit** (`GET /control/v1/audit?sessionId=`) returns `policyId`, `killed`, `killedRuns`,
  the counts `totalCalls`, `allowedCalls`, `deniedCalls`, `killedCalls` and `sealedAuditCount`,
  and the 30 newest of `recentCalls` and `recentSpans`, newest first. The gateway holds a
  session's last 100 records and 80 spans.
- **A record** is `{id, seq, at, runId, sessionId, traceId, mcpMethod, mcpName, decision,
  reason?, durationMs, prevSha256, sha256}`. `decision` is `allowed`, `denied` or `killed`.
  - A tool call has its MCP method and the tool's name.
  - A model call has `mcpMethod` `llm/invoke` and the model as `mcpName`.
  - A Kill Switch pull has `mcpMethod` `control/kill` and `session:<id>` or `run:<id>`. A
    session kill's `runId` is `session_kill`.
  - `allowed` means the gateway forwarded the call. When the upstream then failed, `reason`
    says how: `upstream_status_<n>`, `upstream_timeout`, `upstream_unavailable` or
    `upstream_response_too_large`.
- **The records are a hash chain** a reader can check from the records alone. `sha256` is the
  SHA-256 of `JSON.stringify({prevSha256, seq, id, at, runId, sessionId, traceId, mcpMethod,
  mcpName, decision, reason, durationMs})`, with `reason` left out when there is none.
  `prevSha256` is the hash of the session's record before it, and 64 zeros for the first.
- **A span** goes with each record: `{traceId, spanId, name, service, serviceVersion,
  workloadClass, status, durationMs, at, attributes}`. Its attributes are
  `mcp.protocol.version`, `mcp.method`, `mcp.name`, `blacksand.decision`,
  `blacksand.policy_id`, `blacksand.audit_seq`, `blacksand.audit_sha256` (the first 16
  characters), `blacksand.run_id`, `blacksand.session_id` and `cloud.region`.
- **The trace id** is the caller's when it sends one: `_meta.traceparent` on an MCP request,
  or the `traceparent` header. Otherwise the gateway makes one.

## Telemetry

- **Logs:** the gateway writes one structured JSON line to stdout when it starts listening,
  and an error that stops it from starting goes to stderr. It doesn't log requests: a caller
  reads usage and audit over the control plane.
- **Spans:** nothing is exported unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. When it is, the
  gateway posts each audit record's span to `<endpoint>/v1/traces` as OTLP/HTTP JSON. The
  endpoint must be an `https://` URL, or the gateway doesn't start, and a redirect is not
  followed. A span that can't be delivered within 2 seconds is dropped. An exported span
  carries the trace and span ids, the name, the times and the status, and not the attributes
  above.

## Where its protection ends

- The gateway limits what a run token can do. It doesn't sandbox the agent: an agent that can
  reach a tools server or a model provider some other way isn't stopped by it. Pair it with
  network rules that leave the gateway as the only route out.
- Budgets, usage and audit are in one process's memory. A restart resets them, and two
  gateway processes would each keep their own. Kills are the only state on disk.
- The tools server's answers are passed on as they are, apart from the provider key. What a
  tool returns can still carry instructions aimed at the model.
- The gateway trusts whoever holds the signing key to mint tokens only for work it admitted,
  and trusts the policy file as written.

## The package

Another repository can run the gateway in its own process, and sign the tokens it verifies,
from one tarball.

```sh
npm ci                                  # once, at the repository root
node services/gateway/scripts/pack.ts   # writes dist/blacksand-gateway-<version>.tgz
```

The script prints the tarball's path, then the package's name and version and the commit it
was packed from. `--out DIR` puts the tarball somewhere else. The package is `@blacksand/gateway`.
It isn't published: install the tarball as a `file:` dependency.

| Import | What it gives |
|---|---|
| `@blacksand/gateway` | `startBlacksandGateway`; the types `BlacksandGatewayOptions`, `BlacksandGatewayServer`, `BlacksandGatewayAuditSnapshot`, `BlacksandGatewayUsage`, `GatewayModelUsage`, `GatewayAuditRecord`, `GatewaySpan`, `GatewayPolicy` and `GatewayPolicyTool`; `loadGatewayPolicy` and `toolDeniedMessage` |
| `@blacksand/gateway/policy` | `loadGatewayPolicy`, `toolDeniedMessage` and the policy types |
| `@blacksand/gateway/ed25519-jwt` | `createEd25519Authority`, `verifyCapabilityWithJwks`, `DEFAULT_AUDIENCE` and the token and JWKS types |
| `@blacksand/gateway/policy.example.json` | The example policy, as a path to resolve |

```ts
import { startBlacksandGateway, loadGatewayPolicy } from "@blacksand/gateway";
import { createEd25519Authority } from "@blacksand/gateway/ed25519-jwt";

const authority = createEd25519Authority({ issuer: "my-api" });
const gateway = await startBlacksandGateway({
  upstreamMcpUrl: "http://127.0.0.1:4800",
  controlToken: process.env.BLACKSAND_CONTROL_TOKEN ?? "",
  policy: loadGatewayPolicy("policy.json"),
  authority,
});
const token = authority.signCapability({ runId: "run_1", sessionId: "ses_1", allowedTools: ["search_documents"], allowedModels: [] });
```

## The code

| File | What it holds |
|---|---|
| `src/server.ts` | Starting the service, routing, and ending calls in flight |
| `src/run-token.ts`, `src/ed25519-jwt.ts` | Token verification and the JWKS cache; the token format and its signer |
| `src/llm.ts` | The model upstream: the body rules, the forwarded headers, the stream and its usage |
| `src/mcp.ts`, `src/mcp-protocol.ts` | The MCP upstream, and the revision's validation rules |
| `src/policy.ts` | The policy file and its loader |
| `src/kills.ts`, `src/control.ts` | The kill journal, and the control plane's routes |
| `src/audit.ts` | Metering and audit |
| `src/telemetry.ts` | Trace ids, spans and their export |
| `src/scrub.ts`, `src/http.ts` | The key scrubber; refusals and bounded body reads |
| `src/main.ts` | The service's entry point: the environment in, a listening gateway out |

## Tests

```sh
npm test                 # at the repository root: the fast tier, the gateway's tests included
npm run test:deep        # adds streams.deep.test.ts (real timers) and pack.deep.test.ts (the tarball)
node --test services/gateway/test/mcp.test.ts   # one file
```

The tests start the gateway on loopback in front of a stand-in tools server and a stand-in
model provider (`test/harness.ts`), and send it requests written out by hand. The tarball test
packs the gateway, installs it as a package and compiles and runs a consumer against it.
