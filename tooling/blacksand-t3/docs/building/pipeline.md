# The build pipeline

> **Applies to:** every build, macOS and Linux, on each machine and in CI. Code:
> `tooling/blacksand-t3/lib/build.mjs`, `tooling/blacksand-t3/lib/strip-engine.mjs`,
> `tooling/blacksand-t3/lib/smoke.mjs`, `tooling/blacksand-t3/lib/looks.mjs`, `tooling/blacksand-t3/lib/files/tripwire.cjs`. Tests:
> `tooling/blacksand-t3/test/build-*.test.mjs`, `tooling/blacksand-t3/test/strip-rules.test.mjs`.

Each update builds the pinned upstream commit from source. It builds as the
[build account](build-account.md), in a private `TMPDIR`. If a step fails, the update
stops and the installed build stays.

1. **Strip rules.** The rules write only inside the checkout, and a symlink in the
   checkout never redirects a rule's write ([upstream rules](../updates/upstream-rules.md)).
2. **Host scan.** After the rules run, the build checks every host that the app source
   it's about to build writes in a URL against `tooling/blacksand-t3/lib/known-hosts.txt`.
   Code a rule removes isn't checked; code upstream moves is. It reads
   hosts the way a URL parser does, in lowercase and punycode, without userinfo or a
   trailing dot. IP literals count as hosts. The scan skips names under the reserved
   `.invalid`, `.test`, `.localhost` and `.example` TLDs, and it skips loopback
   addresses. It doesn't skip `example.com`, `example.net` and `example.org`, because
   they resolve, so each use of them is listed. An unlisted host aborts the update. It
   may be a new phone-home that no rule targets and the smoke test never triggers.
   Look at what talks to the host, then add a rule or list the host with a note.
   Listing a host means someone looked at it, not that it's allowed.
3. **Dependency installs.** The build resolves and checks dependencies before it
   installs anything ([dependencies](dependencies.md)).
4. **Typecheck.** The build typechecks every package the rules edit, so the injected
   files still match upstream's interfaces. A type error in a file that a feature
   added or edited leaves that feature out. Any other type error stops the update.
5. **Package.** The build packages the app, with the staged production install
   guarded ([dependencies](dependencies.md#the-staged-production-install)).
   The optional `parallel-build` rules compile the Rust resource monitor in
   parallel with the desktop, server and web bundles. The server copies the web
   client only after both compilers succeed. The monitor goes into a separate
   directory under the current stage and moves into place after the desktop
   resources are copied. Packaging requires all the outputs. If a rule in this
   group stops matching, the build starts over with upstream's task order.
   A compiler or packaging failure still stops the build. The web build omits
   source maps that Electron excludes from the app. Server source maps remain
   available for the packager's native dependency checks.
6. **Forbidden-endpoint scan.** The build scans its output for known telemetry
   endpoints and keys. It scans the packaged app the same way, right after collecting
   it. The scan reads unpacked `node_modules` and binaries, matches any letter case,
   and also reads UTF-16. A single case-insensitive search for the encoded byte
   strings filters out clean chunks. Potential hits get an exact byte check for
   every label, including overlapping ones. Adjacent chunks overlap by the
   longest encoded pattern minus one byte.
7. **Packaged network check.** The server runs under the [tripwire](#the-network-check)
   with an empty profile. For an install, this uses a disposable copy of the staged
   app. The updater checks the staged digest again before signing.
8. **Sign.** On macOS the owner signs the verified artifact.
9. **Stage or install.** An update the app starts is staged until the app restarts.
   Any other update installs it now.

`blacksand t3 check --build` runs steps 1 to 7 without installing.
The standalone smoke command exercises startup separately.

## Download progress

The sidebar download builds the approved release locally. Hover over the ring
for the current step and percentage. While verifying dependencies it shows
how many new package versions have been checked. The percentage measures
progress through the steps and does not predict time remaining.

Online polls and floating updates share verified npm facts for five minutes in
the updater's private `state/dependency-metadata.json` (at most 1 MiB).
Each run checks the registry clock, parses both lockfiles, checks for
substitutions and applies the current age limit. A hit requires the same
baseline lockfile, package version and integrity. It preserves advisory notes
and never extends the expiry. Missing, expired or invalid entries trigger a
registry lookup. The builder still checks its own dependency resolution.

## Incremental compilation

An isolated `check --ref <full SHA>` can use the existing mirror when a
canonical release tag resolves to that exact commit. Missing or mismatched
tags, moving refs, floor checks and `--no-cache` still trigger a fetch.
Upgrades always refresh and verify the release independently.

Isolated `check --build` runs and signed-policy updates (including sidebar
downloads) can reuse verified compiler output. The web client,
server, Electron desktop and native resource monitor have independent slots.
After the final host scan, the builder restores matching outputs into a clean
checkout. The server slot excludes `dist/client`. The CLI always copies the
current web output into the current server and the packager applies branding.
When all three JavaScript units hit, the packager invokes that CLI directly
and avoids starting the workspace task runner.
Production dependency checks, packaging, artifact scanning, network observation
and screen checks run every time.

The owner keeps a private `compile-check.json` receipt in the shared state
directory under the update lock. Each run is tied to the exact upstream commit,
version and full local policy digest. A download requires each output's
original compilation to match all three, even if an intervening check reused
it. The version-independent resource monitor from a successful update can
also cross releases under the same policy when its inputs still match.

Checks can consider a wider set of candidates
when the builder code, pin, trust roots and gate files are compatible. For
strip recipes and injected TypeScript and CSS, the actual post-strip files
determine whether each output can be reused. Every gate uses current policy.

- Each JavaScript key covers its app source and transitive workspace sources.
  The graph uses package manifests and scans for literal sibling imports. The
  server's build-order dependency on the web client is handled by the fresh
  copy. Web licensing also reads the server's device tool versions.
- Manifests, lockfiles, installed resolution, task runner, shared configuration
  and unclassified files are common inputs. The root `.repos` reference trees
  sit outside the build. A detected import from them disables bundle reuse.
  A version change rebuilds all three JavaScript units because packaging
  rewrites release manifests.
  Checks can reuse them across commits when version and inputs match.
- The monitor key covers the crate, Cargo configuration, toolchain, target
  and relevant packager functions. It can survive a nightly version change.
  Missing or ambiguous monitor functions disable native reuse.

The build account keeps two slots per unit under its own `state/compile-v2`.
Receipts from the earlier combined cache cause a cold build.
On restore, the builder copies through private scratch space, hashing relative paths, modes
and bytes with SHA-256. A mismatch, unsupported entry or missing receipt
causes a rebuild. The owner accepts only fixed unit names, slots and digests,
and atomically replaces its receipt only after all gates including Chrome
pass, with no features omitted and the same policy still in effect.

This detects changed cache contents relative to the last successful verification.
The dependency graph cannot infer every dynamic filesystem read. When a new
generator reads another package directly, include that input in its key.
The builder still runs untrusted code and can misreport what it compiled.
Use `check --build --no-cache` for an independent rebuild. Upgrades (including
floor repairs), explicit refs on updates, unpinned updates, age overrides,
forced updates and unisolated builds bypass the compiler cache.
`update --no-cache` bypasses both caches while preserving normal release
selection and reuse of eligible staged builds.
The `check --json` result reports `cache.web`, `cache.server`, `cache.desktop` and `cache.monitor` as
`hit`, `rebuilt` or `disabled`, with `recorded` indicating receipt publication.
The cache field is null when bypassed. A participating `update --json` emits
a separate `compilation` event after successful staging or installation.

## The smoke test

The build boots the newly built server with a network tripwire preloaded
(`tooling/blacksand-t3/lib/files/tripwire.cjs`). The server gets a minimal `PATH` and an
empty `HOME`, so it has no harness credentials.

- **What it catches.** The tripwire blocks and records every non-loopback connection,
  DNS lookup and UDP send from Node. It does this in the server, in its workers and in
  every Node process the server starts. The tripwire always loads first. It goes at
  the front of `NODE_OPTIONS` and of each worker's options, so nothing preloaded runs
  before it.
- **Network clients.** The tripwire blocks the network clients the server spawns, such
  as curl, ssh, nc, or a git command that talks to a remote. It lets a client run only
  to ask for its version or help. The tripwire recognises a client by the program that
  actually runs, whatever name it's started under, and it follows links to find that
  program. This holds for a client started directly or through wrappers (`env`,
  `env -S`, `exec`, `nohup`, `timeout` and others). It also holds in shell command
  lines, from sync calls and from `process.execve`. The tripwire looks up each command
  where the program that runs it would look.
- **Lines it can't read are failures.** The tripwire blocks a wrapper used in a form
  it can't read. It also blocks a shell line that changes how its commands are found
  (`cd`, a `PATH` change, `alias`, `hash`, `source`, `.`). It blocks a line that runs a
  command word that isn't plain, such as `$x`, `~`, a glob, or quotes or escapes inside
  a word. It logs each of these as `(unreadable)`, which fails the smoke test.
- **Pass condition.** The server answers with the CSP in place and makes zero network
  attempts in 20 seconds.
- **Control.** Unstripped upstream trips the tripwire within seconds, by contacting
  PostHog and GitHub.

## The network check

Before signing, the update boots the new build's packaged server under the same
tripwire, offline and with an empty profile (`tooling/blacksand-t3/lib/looks.mjs`).
Headless Chrome pairs with it and opens the home screen, with the version card
hovered, and two Settings pages, a few seconds each. Nothing is photographed. If the
server tries to reach the network, even when Chrome couldn't open a page, the update
fails and installs nothing. It also fails if the check couldn't run: the server didn't
start or pair, Chrome failed, or a page didn't render or had no version card to hover.
The app's update button shows this step as "checking the app for network calls".

## Limits

- **The smoke test covers startup only.** It runs the built server's first 20 seconds
  with an empty profile. It watches Node networking only, plus the known network
  clients the server starts. It runs the build's `apps/server` output under the
  build's Node, not the packaged Electron app. It doesn't exercise the desktop's main
  process, a stored configuration, a signed-in provider, anything you do in the app,
  or anything that starts later.
- **The tripwire can't see everything.** It can't see native code, interpreters such
  as python or perl, or a network client copied under another name rather than
  linked. It can't see any other program that opens its own sockets. The host scan,
  the forbidden-endpoint scan and the strip rules are the checks for those.
- **The tripwire reads shell lines heuristically.** It isn't a full shell parser. It
  follows the forms it knows and refuses a line it can't read. So a new upstream shell
  line can hold an update until the tripwire supports that form. It doesn't read a
  script file run without `-c`, or a login shell's startup files.
- **Screen coverage depends on Chrome.** Without Chrome the server still boots
  and the tripwire and CSP checks run. Browser interactions are skipped.
- **The scans read literal text.** They can't see a name assembled at runtime. For
  `${region}.example.org`, the host scan checks only the domain written after the
  expression. They also can't see content inside compressed files.

## Diagnosing a failed verification

For intermediate type fixes, use `check --ref <sha> --typecheck --json` in
the worktree CLI. This stops after the final host scan, produces no artifact
and cannot update a floor. Use `check --ref <sha> --build --json` for a full check. The terminal
`check` event reports gate outcomes as `passed`, `failed`, `skipped` or
`not_run`. The separate `skipped` list names omitted optional features.
Without Chrome, the packaged server and CSP checks still run and the screen
check is marked skipped. A rule failure also triggers a static host scan of
the partially stripped tree. Findings there need review against the final
tree. No code from that partial tree runs.

A failed check can return a drift ID. Inspect it with
`drift show <id> --level L1 --json`. Guest diagnostics include package names
and their presence in the staged manifest, installation and lockfile.
`added` refers to the delta against the verified workspace lockfile.
Command diagnostics retain the program name and omit arguments. Every
tripwire failure blocks verification.

| Reason | Evidence to review |
| --- | --- |
| `tripwire_unreadable_exec` | Shell or wrapper syntax the parser could not establish |
| `tripwire_client` | A recognized client blocked before execution |
| `tripwire_egress` | Connection, DNS, UDP or unrecognized event |
| `network_check_incomplete` | Server startup, CSP, browser or observation failure |

For a floating release use `upgrade --no-install --if-stranded --channel <channel> --ref <tag> --expect-sha <sha> --json`
in place of a separate build and floor upgrade. The CLI checks the old
floors, verifies the candidate once under the update lock and rechecks the
tag, policy and artifact digest. Only a fixable failure of that channel's
floating floor permits a write. Run `check --floor --json` afterward.
No token, executable or cached verdict from a prior invocation substitutes
for a verification step. Signing and installation remain separate.
