# Blacksand gateway

One Node 26 process per installation between sandboxed agents and everything they reach outside the sandbox: the vendors'
model APIs, the MCP tools server, intranet services and granted public hosts. It holds the owner's approved CLI subscription
logins (Claude Code, Codex, Grok Build, Muse Code, Antigravity `agy`) and the Anthropic credit key, relays each genuine CLI's
own native requests with the right login swapped in, meters usage and quota into one hash-chained record stream, and keeps
kills, taint and flags in one journal. It has no dependencies: built-ins only.

The design is the merged gateway spec (v2.1). This file is its operating contract. Placeholders (`example.com`, `<owner>`,
`123456789012`) stand for real values.

## What it protects, and where that ends

| Control | What it does | Where its protection ends |
|---|---|---|
| Run admission (`src/runs.ts`) | A sandbox holds one random run key. It works only while the run's issuer has admitted it with a signed, current token (renewed at least every 10 min), up to an absolute deadline embedded in the run ID | A stolen key spends what remains of its run's grant until the run ends or is killed |
| Signed policy (`src/policy.ts`) | Every destination, operation, header rule, login, limit and switch comes from one owner-signed file, pinned by SHA-256. Unknown or duplicate keys, ambiguous routes and missing evidence stop startup | A signed policy that grants too much is enforced as written |
| Custody (`src/grants.ts`) | Logins live only in private `0600` files under the state directory, one per grant, with a generation and a state machine. Refresh is demand-driven, once, with the CLI's own OAuth client and its last proven User-Agent; an unknown outcome is never retried | A compromised gateway exposes every login. Local deletion revokes nothing at the vendor |
| Native relay (`src/native.ts`, `src/wire.ts`) | Each request body is parsed strictly, checked field by field and rebuilt; only listed headers pass; each added header is listed with its source and reason; replies are guarded against every secret the attempt holds | The gateway cannot prove which process in the sandbox sent a request, or how the vendor bills it |
| Response guard (`src/guard.ts`) | Catches routine reflection of a secret (as written, percent, form, base64, behind JSON escapes, across chunk boundaries) before the byte that completes it leaves | Not deliberate encoding by a malicious upstream |
| Records (`src/records.ts`) | One ordered, fsynced, hash-chained JSONL stream: admissions, accepts and ends of every call, credential changes, kills, guard verdicts, quota. A line that cannot be written refuses the call | An unkeyed chain cannot prove integrity against the writer: pin heads externally |
| Journal (`src/journal.ts`) | Kills, taint and flags, replaced atomically, never pruned | A kill cannot undo bytes already sent or vendor effects |
| MCP guard (`src/mcp.ts`, `src/hooks.ts`) | Untrusted tool output taints the session before release; hooks can flag or block, never allow or kill | Planted text can lock a session out of writes (by design: start a new session) |
| Tunnels (`src/connect.ts`) | CONNECT to exact granted host:port only, resolved and checked once, bounded in count, bytes and life; no TLS interception | Data the agent sends where it is allowed to |

## Listeners

Each listener has its own route table and refuses a browser `Origin`, coded request bodies and upgrades. Every non-loopback TCP
listener is TLS.

| Listener | Routes | Authority |
|---|---|---|
| data | `GET /healthz` (public), native operations, `POST /mcp`, `/intranet/<endpoint>/<path>` | the run key or the current run JWT (`Authorization: Bearer`; Anthropic routes also `x-api-key`) |
| connect | `CONNECT host:port` | `Proxy-Authorization: Basic` of `run:<runKey>` |
| control | `/control/v1/…` | one issuer's bearer |
| admin | `/admin/v1/…` | the owner's bearer (and, on a Serve socket, the configured login) |

`/healthz` answers exactly `{"status":"ok"|"degraded"|"unavailable","records":"ok"|"failed","guards":1}`: 200 for `ok` and
`degraded` (free space on the state volume is below twice the records reserve; one `control/low-space` line records the
crossing, and nothing calls out), 503 for `unavailable` (a failed record write, an unfinished loosening, or a clock behind the
last record).

## Inputs

The gateway reads only these. Every address, port and range is in the policy. Nothing has a default.

| Variable | Rule |
|---|---|
| `BLACKSAND_POLICY_FILE`, `BLACKSAND_POLICY_SHA256` | The policy path and its pinned digest from the verified release. Read once; those bytes are hashed |
| `BLACKSAND_STATE_DIR` | Persistent absolute directory outside the temporary folder, initialized once with `node src/main.ts init` |
| `BLACKSAND_IMAGE_DIGEST` | `sha256:<hex>` of the running image; qualified routes must name it |
| `BLACKSAND_TLS_CERT_FILE`, `BLACKSAND_TLS_KEY_FILE` | The TLS pair, required when any listener uses TLS |
| `BLACKSAND_UPSTREAM_MCP_TOKEN` | Required exactly when the policy's `mcp.bearer` is true |
| `BLACKSAND_HOOK_<ID>_TOKEN` | One per configured hook; an unused one is refused |

Any other `BLACKSAND_` variable is refused. Admin and issuer bearers are never inputs: only their SHA-256 digests are in the
policy.

Make the installation's CA and the gateway's TLS leaf ECDSA P-256 or RSA, not Ed25519: Apple's `/usr/bin/git` and `curl`, and
other LibreSSL clients, can't verify an Ed25519 certificate (`unsupported algorithm`). The test fixtures in `test/tls/` are P-256
for the same reason.

`web_fetch` (fetched by standing egress) trusts Node's bundled roots plus the host's system store (the macOS keychain's trust
settings, the Linux CA bundle). A TLS-inspection root installed on the host is then trusted for fetch as well: keep TLS inspection
off on the Builder.

## Commands

```sh
node src/main.ts init                          # offline: create a new state directory (refuses a non-empty one)
node src/main.ts serve                         # verify everything, rebuild runs from records, listen
node src/main.ts archive SEQ DEST LINE_BYTES   # offline: move whole record segments up to SEQ to DEST, write the anchor
node src/main.ts migrate-kills LEGACY MAP      # offline: import a legacy kills.jsonl under an owner-verified prefix→issuer map
node src/main.ts resolve-resume ISS            # offline: pair an unfinished issuer resume with what the journal holds
```

Startup verifies the state directory, every record segment and the journal, refuses a clock behind the last record, rebuilds
admissions, spend and terminal state, and finishes interrupted closes before it listens. It makes no call to any vendor.

## Policy

`policy.example.json` is a complete qualification policy: one issuer (`lab`), two Claude logins behind one `qualify` route, an
MCP upstream with one internal scanner hook. Its values are fixtures, never production defaults. Field rules (all enforced at
load):

- `version: 3`. `listeners` names each listener; every physical bind serves one plane. A single-plane listener is a Unix
  `socket` (with a numeric `gid`: shared `0660` in a `0750`/`2750` leaf; without: private `0600` in `0700`) or a TCP
  `host`/`port`; `tls: true` selects TLS on either, and TCP off loopback must be TLS. A control-only listener names its data
  path in `for` (no aliases, chains, missing or duplicate partners). A data Unix socket may carry the Serve forwarder's one
  `login` (private only). The cluster floor is one multi-plane listener with `planes: ["data","connect","control"]` and a
  `ports` entry per plane. Exactly one `admin` listener (private socket or loopback). All binds go through `src/listen.ts`.
- `adminSha256`, `capacity`, `records`: as in the example.
- `principals.<issuer>`: the data `listener` it uses (never a control or admin bind), `audience`, a `prefix` disjoint from
  every other issuer's, `jwksUrl` or static `jwks`, the issuer bearer's `controlSha256`, the grant ceiling (including
  `repos`, empty until Git repositories are configured) and all limits (including `gitCalls`). Tokens are intersected with the
  ceiling and the catalogue. Keys, tokens and control bearers work only on the issuer's own path.
- `standing`: null for the cluster; otherwise the pinned egress policy digest, the state `volume`, the `suspend` socket,
  `heartbeatMs < ackMs < leaseMs` and every issuer's standing egress listener (or null).
- `providers.<anthropic|openai|grok|meta|antigravity>`: the approved acknowledgement, ordered logins `{label,kind}`, exact
  native model IDs, the CLI's pinned OAuth `refresh` or null, `quotaCheck`, Anthropic's `creditFallback`, and `routes`.
- A route pins method, exact local path, absolute upstream URL (which must match the compiled operation table in
  `src/providers.ts`), size caps, `pass`, `return`, `betas`, `add` (each addition with source and reason), Claude's
  `planWindowClaims`, `qualified` evidence, and state `off | qualify | on`. `on` needs evidence naming this image and the route's
  contract hash; `qualify` needs a qualification deployment (`qualifyIssuer`).
- `mcp`, `tools` (the guard's eight fields), `hooks` (embedded registry), `intranet`, `network` (resolvers, approved private
  ranges, every destination host:port).

## Runs (control plane)

| Call | Body / answer |
|---|---|
| `PUT /control/v1/runs/:runId` | `{token, runKeySha256, deadline, delegations}` → `{runId, sessionId, leaseExpiresAt, policySha256, imageDigest}` |
| `DELETE /control/v1/runs/:runId` | → `{receipt}`; a repeat returns the same |
| `GET /control/v1/runs/:runId/receipt?after=&limit=` | → `{receipt, lines, next, through}` |
| `POST /control/v1/runs/:id/kill`, `/sessions/:id/kill` | optional `{reason: "operator"|"compromise"}` |
| `GET /control/v1/sessions/:id/{status,records,usage}` | status: kills, taint, flag, reasons, `limits:[{provider,label,state,reset_at}]` |

The first PUT commits an `admit` line before the run goes live. The same PUT returns the prior success without recharging.
A newer PUT may only narrow. DELETE or the deadline closes admission, drains the run's work, commits `end` and freezes the
receipt: `{schema:"blacksand.gateway-receipt/1", issuer, run, session, imageDigest, policySha256, firstSeq, lastSeq, rows,
digest, headAtEnd}`, where `digest` is the SHA-256 of the run's exact lines, each followed by LF. A closed ID is never
admitted again. No normal end enters the kill journal.

## Admin plane

`GET /admin/v1/providers` (catalogue: digests, acknowledgements, qualification, logins' expiry and state, unsupported
field/beta counters), `GET /admin/v1/{usage,limits,records}` (filters `issuer`, `run`, `session`, `provider`; paging `after`,
`through`, `limit` 1–500), `POST /admin/v1/issuers/:iss/suspend {reason}` and `/resume {generation}` (durable issuer
suspension; 200 only after standing egress acknowledges; `resolve-resume ISS` pairs an unfinished resume offline),
`POST /admin/v1/issuers/:iss/{runs,sessions}/:id/kill`, `POST /admin/v1/issuers/:iss/sessions/:id/restore`
(the only restore), and custody: `POST /admin/v1/providers/:p/credentials` `{label, material}`, `DELETE …/:label`,
`POST …/:label/{activate,suspend,resume,quota-check}`.

### Provisioning a login

Run the genuine CLI login in a disposable, isolated provisioning environment (never as the gateway's user), import only the
required fields over the admin path, then prove the provisioning files and keyring entries are gone, no other refresher remains
and a fresh local check finds no login, and only then `activate`. An import stays `pending` until then.

### Suspected compromise

Isolate the gateway, stop admissions and kill affected runs; suspend local grants. **Local deletion revokes nothing at the
vendor**: from a clean device revoke every affected session, grant, setup token and API key at each vendor. Rotate the admin,
issuer, signing, hook and delegation secrets. Preserve the records, compare their head with the externally pinned one, rebuild
from the verified release, and re-import fresh grants.

## Refusals

Every refusal the gateway writes itself carries `x-blacksand-refusal: <code>` and `{"error":{"code","message"}}`. MCP keeps its
JSON-RPC error numbers. A vendor's own answer keeps its status after guarding.

| HTTP | Codes |
|---|---|
| 400 / 413 / 415 | `invalid_request`, `invalid_id`, `invalid_utf8`, `mcp_invalid_request`, `invalid_output_cap` / `payload_too_large` / `encoded_request` |
| 401 / 407 | `unauthorized`, `run_unknown`, `expired` / `proxy_auth_required` |
| 403 | `origin_forbidden`, `run_killed`, `policy_denied`, `unsupported-field`, `unsupported-beta`, `provider-tool`, `remote-input`, `stored-state`, `tool_denied`, `tool_denied_flagged`, `tool_denied_tainted`, `guard_response_blocked` |
| 404 / 405 / 408 | `not_found`, `mcp_method_not_found` / `method_not_allowed` / `upload_timeout` |
| 409 / 429 | `run_conflict`, `check_busy` / `budget_exhausted`, `capacity_exceeded` |
| 502 / 504 | `upstream_error`, `encoded_response`, `secret_in_response`, `upstream_response_too_large` / `upstream_timeout` |
| 503 | `records_unavailable`, `taint_not_durable`, `state_unavailable`, `credential_needs_owner`, `guard_unavailable`, `jwks_unavailable` |

## Launching a run (`blacksand-run`)

`blacksand-run [--profile NAME] -- COMMAND …` starts a run at the local signer, runs COMMAND with the run's carriers, and stops
the run when COMMAND ends (`src/blacksand-run.ts` has the full contract). COMMAND stays in the launcher's terminal, process group
and session, so an interactive agent keeps its TUI, Ctrl-C, job control and `/dev/tty` prompts. SIGTERM sent to the launcher is
forwarded to COMMAND; so are SIGINT and SIGHUP when the launcher has no terminal on stdin (from a terminal the kernel already
delivers them to the whole foreground group, and forwarding would double them). On the launcher's own error COMMAND is killed
and the run stopped; a normal exit stops the run and kills nothing else.

The guarantee is authority: once the run stops, every process it started loses gateway access at once (the run key and token
stop working). Background processes COMMAND leaves behind, and COMMAND itself after a SIGKILL of the launcher (which can't be
caught), keep running locally with no gateway authority until they exit. To have them reaped as well, start launches in a
systemd scope (or the platform's equivalent) and stop the scope.

## Not yet provided

- A Mac `launchd` deployment. The gateway supports the Mac shape (Unix-socket control and admin listeners, loopback data and
  CONNECT listeners, one persistent private state directory), but no launchd job definition or installer ships in this change.

## Qualification

No route is qualified. Registration, owner approval and a successful qualification are three different facts. `QUALIFY.md`
is the owner's procedure and its capture tooling; only a new owner-signed policy commit turns a route `on`.

## Tests

`npm test` runs the fast suites (`test/*.test.ts`: real loopback sockets, injected clocks and file-system faults); `npm run
test:deep` adds the load and pack tests. Test TLS fixtures are in `test/tls/` and are trusted only by the tests that pass them.
