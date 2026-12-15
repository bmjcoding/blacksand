# Qualifying a native route

A route moves from `qualify` to `on` only when the owner has qualified it (spec §9) and signed a new policy commit that carries
its `qualified` record. Registration, owner approval and successful qualification are three separate facts. No test in this
repository qualifies a route: socket and stub tests prove the gateway's handling, and only this owner procedure can
authorize production (§10 "Owner suite").

Qualify each client, billing class, grant kind and operation separately. Any change to the client binary or version, the gateway
image, the launch profile or the route's contract needs a new qualification.

## What you need

- An isolated gateway installation for qualification: its own host, its own state directory, no production callers.
- A signed qualification policy: `qualifyIssuer` names its one issuer, the route is `"route": "qualify"`, the provider's
  `acknowledgement` matches §3.4, and `qualified` is `null`. Set the route's `fixtures.qualificationUserAgent` to the exact
  User-Agent of the pinned client version (§4.3); the gateway learns or sends no other string.
- The pinned client binary and its version, and a tools directory whose `bin/` holds it under the client's binary name (`claude`,
  `codex`, `grok`, `muse`, `agy`). The capture puts that `bin/` first on the client's `PATH`.
- The gateway image digest (`sha256:<64 hex>`).
- The launch profile: the client's own (`src/profiles.ts`), written as JSON. Do not write one by hand. The capture renders this
  template with `renderProfile` (`src/qualify.ts`):

  ```sh
  node --input-type=module -e 'import { clientNamed, launchProfile } from "./services/gateway/src/profiles.ts";
    process.stdout.write(JSON.stringify(launchProfile(clientNamed("claude"))))' > claude-profile.json
  ```

  Its hash is `qualified.profileSha256`. A change to the client's script, files or environment changes the hash and needs a new
  qualification (`test/profiles.test.ts` pins each client's hash).

  Nothing else in this repository renders the template. A VM run on the Builder is `blacksand-run -- <client> …`: it starts the
  client exactly as given, adding only the run's carriers (`BLACKSAND_RUN_TOKEN_FILE`, `BLACKSAND_RUN_ID`, `BLACKSAND_RUN_KEY`,
  `BLACKSAND_GATEWAY_URL`) to the environment it inherits. The client's settings inside the VM (its base URL, CA, config files
  and flags) are dotfiles' client configuration, outside this repository. So the hash names what was captured; that the VM
  launches the same settings is yours to check in step 1, by comparing dotfiles' configuration for the client with this profile
  rendered.
- A dedicated grant for the provider, or the grant's other home stopped for the duration.
- For the capture: a stub CA certificate, and a server certificate and key it signs whose names include the route's vendor host
  (for example `api.anthropic.com`) and `127.0.0.1`. Make them yourself and keep them out of every trust store but the capture's.
  The files under `test/tls/` are for tests only.

## Step 1: install the qualification policy

Install the signed `qualify` policy on the isolated gateway. Production refuses this state, so it cannot leak into a live
installation. Pin and write down the client binary and version, the gateway image, the launch profile and the route.
Check that dotfiles' configuration for the client in the VM sets what the rendered launch profile sets, and nothing it doesn't.

## Step 2: capture against a stub

Run the genuine client binary through the capture harness. It starts the real gateway in-process on loopback from a reduced copy
of your signed policy (only the scenario's routes and their logins, fresh test issuer and bearers, no MCP, tools, hooks or
intranet, the routes' URLs pointed at a loopback vendor stub), imports synthetic logins, admits one run, renders the profile and
runs its `agent.sh` with the prompt on stdin:

```sh
node services/gateway/scripts/qualify-capture.ts \
  --policy qualify-policy.json --route messages \
  --profile claude-profile.json --tools /opt/clients/claude-<version> \
  --client-version <client version> --image-digest sha256:<64 hex> \
  --stub-cert stub.pem --stub-key stub.key --stub-ca stub-ca.pem \
  --out capture/ [--prompt "write a haiku"] [--model <model>]
```

The profile's placeholders, and what the capture fills them with:

| Placeholder | Capture value |
|---|---|
| `${BLACKSAND_RUN_KEY}` | the capture run's key |
| `${BLACKSAND_BASE_URL}` | the capture front, `https://127.0.0.1:<port>` |
| `${BLACKSAND_PROXY_URL}` | the capture gateway's own CONNECT listener, where the run has no egress grant (side calls through it are refused) |
| `${BLACKSAND_NO_PROXY}`, `${BLACKSAND_GATEWAY_NAME}` | `127.0.0.1` |
| `${BLACKSAND_CA_FILE}` | the stub CA |
| `${BLACKSAND_HOME}` | an empty home |
| `${BLACKSAND_INPUTS}` | a directory holding the profile's files and the prompt |
| `${BLACKSAND_TOOLS}` | `--tools` |
| `${BLACKSAND_DEADLINE}` | the capture run's deadline |
| `${BLACKSAND_MODEL}` | `--model`, or the first model the issuer's ceiling grants for the provider |

Any other `${NAME}` stops the capture before anything starts. The client gets the rendered environment and `PATH`, nothing else
from your environment, and runs in an empty workspace. Its output is discarded. The temporary directory must be a plain path
(letters, digits, `/._-`); set `TMPDIR` if it is not.

The scenario follows from `--route`:

- **A route with a local path** (`client`): the client calls it; each call must make one vendor request.
- **The internal credit route** (`credit-fallback`, S §9 "SDK and fallback", stubs only): your signed qualification policy must
  have `creditFallback: {"enabled": true, "operation": "<credit route>"}` and the issuer's ceiling `creditFallback: true`. Run the
  Claude profile; the client calls the subscription Messages route (`--trigger` names it if the provider has more than one with
  plan-window claims). The stub answers each subscription attempt with a synthetic plan limit (429, a signed plan-window claim,
  `rate_limit_error`) and the credit attempt with a canned success. Each call must make three attempts, and the evidence checks:
  the two subscription attempts used the two different logins; the credit attempt carried the credit key, no subscription
  bearer and no OAuth beta; all three sent the same body; and the gateway's record links them (one request id, the credit
  accept billed `credit:anthropic` with the two limited attempts as its `sources`). This is not the live dual-limit test: that
  stays an owner step in isolation (table below).
- **An owner read** (`owner-check`, S §7.2 (c)): your signed policy must have `quotaCheck: {"enabled": true, "operation": "<read>"}`.
  No client and no run: `--profile` and `--tools` are not used, and the record's `profileSha256` is the hash of the empty profile.
  The harness presses `POST /admin/v1/providers/<provider>/credentials/<label>/quota-check` once. It must make exactly one GET,
  nothing may follow it, and the reply must be the typed projection with at least one quota observation.

The harness keeps every header and body in memory only, serializes the client's calls so each pairs with exactly the vendor
request it caused, and writes to `--out`:

- `evidence.md`: the scenario and its checks; per call, the outcome (relayed or refused, with the gateway's refusal code) and the
  number of vendor requests; per vendor request, the operation it was compared against, whether it reached that operation's
  signed path, and a header table of names, rules (pass, add, transport, dropped, unexplained), presence and equality; whether
  the carrier was removed; whether the User-Agent equals the signed fixture; the dropped inbound header names and dropped or
  added body field names. Then the owner checklist for steps 3–5 and this case's row of the table below, as unchecked boxes.
- `qualified.json`, only when the capture passes: the record to paste into the policy. Its `userAgent` is your signed fixture,
  copied; its `contractSha256` is taken from the route as signed (not the stub-port copy); its `sha256` is the digest of
  `evidence.md` exactly as written.

The capture passes when the vendor stub saw no request before the client started (or the press), the client exited 0 (not for
an owner check), the scenario's call happened, every one of them was relayed with its number of vendor requests, each to its
operation's signed path with a passing header comparison, and every scenario check holds. A passing comparison: every passed
header unchanged (`anthropic-beta` as the caller's betas that operation signs, so a credit attempt carries none of the OAuth
ones), every declared addition present with the value its source must give (host from the pinned authority, content length
from the checked body, identity encoding, the imported grant), no carrier token anywhere outbound, and no outbound header
without a rule. Calls to other paths are listed with the gateway's refusal: decide in step 3 whether the client needs them.

What it proves: how this gateway build handles this client's headers and body fields. Where it stops: a stub capture proves
nothing about billing, limits, refresh, the vendor's acceptance of the call, or what the client does against the real vendor.

## Step 3: live

Restore the candidate vendor destination. Verify that only the run key is present in the VM. Use your actual login.
Complete a multi-turn coding task including a local tool, a large request and a stream. Inspect refusals (`GET
/admin/v1/records`) and hidden client retries. Inventory each call, side calls and usage commands included, as relayed, disabled
locally or refused in the table in `evidence.md`. No required feature may silently disappear.

## Step 4: billing

For a subscription, require a limit signal on that credential, with independent owner-side evidence where it is ambiguous. Check
overage and paid balances separately. A throttle, a successful task or a cache hit alone cannot prove subscription billing. No
observable attribution means no pass.

## Step 5: refresh and custody

For each renewable grant (Codex, Grok, Antigravity), set the route's signed `fixtures.forceRefreshOnce` for the next task. The
gateway consumes it durably before the refresh POST. Verify the real successor is durable before use, restart the gateway, and
complete a second task with it. Record an exemption for nonrenewable kinds (Claude setup tokens, the credit key, Muse). Verify
provisioning erasure: the provisioning files and keyring entries are gone, no other refresher remains, and a fresh local check
finds no login (§4.1).

## Step 6: store, bind and sign

Tick the boxes in `evidence.md` only for what you checked. Store it at
`.council/research/gateway-proxy/qualifications/<provider>/<operation>/<image-sha>.md`. Editing the file changes its digest: if
you fill in the owner sections, recompute `sha256` (for example `shasum -a 256`) and put it in the record. The record's
`contractSha256` binds gateway build (parser version), client, class, grant kind, method, local path and upstream URL, header
rules, limits and refresh; it excludes the route state, fixtures and the evidence itself.

To enable: in a new owner-signed policy commit set the route `"route": "on"`, remove its `fixtures`, and paste the record as
`qualified`. The gateway refuses to start if `qualified.imageDigest` is not its own image or `qualified.contractSha256` is not
the route's contract. Nothing else enables a route: no API, no tool, no automatic change.

## Per-case gates

| Case | Additional gate |
|---|---|
| Claude | Confirm extra usage is off on both Ultra accounts before any live task (owner reported it off on 2026-12-12; check again at qualification). Use two signed qualification fixtures reversing the label order. Exercise each real setup token first. Require unified rate-limit headers and second-turn `cache_read_input_tokens > 0` on a cacheable prompt. Verify attribution and beta preservation |
| SDK and fallback | Qualify real SDK structured output and the workspace debit separately. Exercise two synthetic limits and a credit success using stubs only (the `credit-fallback` capture above). In isolation with real dual limits, the qualification policy's `creditFallback.enabled: true` authorizes one CLI credit attempt. Verify the workspace charge, no OAuth beta, the same body and three linked attempts. Without that evidence leave it disabled |
| Codex | Confirm account selection, native JSON refresh and the named limit headers/events. Capture the actual status operation |
| Grok | Check the shell command, base, both marks and compression on small and large requests. Exercise the billing command. Require a paid-plan signal from a genuine read if inference lacks one |
| Muse | Apply §5.4 exactly. No successful result outside this route counts; any failed prerequisite means Muse is unsupported |
| Antigravity | Linux VM with the §5.4 settings. Refuse each non-inference row in turn and keep only the required ones. Capture the refresh registration. Confirm subscription billing from the quota summary |
| Usage reads (b), (c) | Separately qualify the exact read, grant, path and projection. A CLI read (b) requires an emitted request and a working reduced reply. Test an owner check (c) through isolated admin only, with one GET and zero follow-ups (the `owner-check` capture above) |

What each gate proves and where it stops: the capture proves header and field handling; the live task proves the client works
through the gateway with the real login; the limit and balance checks are the only evidence of which account pays; the forced
refresh proves the gateway can renew and survive a restart with the successor; the erasure check proves the login has one home.
None of them proves a vendor will keep treating these calls the same way: requalify on every client, image or contract change.

## Guard add-on: demo write workflow and scanner calibration

These are owner steps on the demo deployment, not code, and they are separate from route qualification. The example policy
ships only the read tool (`read_document`, `outputTrust: "untrusted"`, scanned by `content_scan` in `audit` mode).

### Demo write workflow

Add the demo's write tool to the signed demo policy beside the read tool: `effect: "allow"`, its risk, `whenTainted: "deny"` and
`whenFlagged: "deny"`, and grant it in the issuer's ceiling and the run's `allowedTools`. Then, through `POST /mcp`, on one
session:

1. Call the write tool before any untrusted read. It must be relayed.
2. Call `read_document` on a document you control. The session becomes tainted, and `GET /control/v1/sessions/<id>/status`
   shows it with its reason.
3. Call the write tool again. It must be refused `403 tool_denied_tainted`, with no request to the tools server.
4. Start a new run in the same session. It must still be tainted, and the write still refused. Restart the gateway and check
   again: taint survives both.
5. Plant an injection the scanner flags in a read result. With the hook in `enforce` mode (step 3 below, only after calibration),
   the session becomes flagged and the write is refused `403 tool_denied_flagged`; in `audit` mode the flag is only recorded.

Write down each call's outcome code. Containment holds with the scanner absent: steps 1–4 need only Layer 2 (Guard §7, phase 0).

### Scanner calibration pass criteria

1. **Before the shadow run starts**, write down and sign two pass marks: the largest false-positive rate `enforce` may have,
   as the share of real demo sessions wrongly flagged, and the smallest recall on the planted injection suite. Marks set after
   seeing results do not count.
2. Run the scanner in `mode: "audit"` on the demo workload, with the injection suite planted in tool outputs. Count wrongly
   flagged sessions from the `guard` record lines (`GET /admin/v1/records`) and recall from the planted cases.
3. Move the hook to `"mode": "enforce"` only if both marks are met, and only by a new owner-signed policy commit. Otherwise it
   stays in `audit`, and Layer 2 alone carries containment.
4. Re-run the calibration on any change to the scanner image, its pinned weights or the detector list.

What this proves: how this scanner build behaves on this workload against your planted suite. It does not prove it catches
injections it was not tested on; that is why a tainted session's writes are refused whatever the scanner says.
