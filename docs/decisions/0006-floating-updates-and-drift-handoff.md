# 0006. Floating upstream updates and rule-drift handoff

- **Status:** Accepted
- **Date:** 2026-12-14
- **Amends:** [0005](0005-signed-pr-adoption.md)

## Context

[ADR 0005](0005-signed-pr-adoption.md) retired the automated evaluator and moved `main` to signed pull requests with hardware-signed merges. Under that model, `tooling/blacksand-t3/pin.json` pinned each channel to one exact upstream tag, so adopting a new upstream nightly required a hardware-signed version-bump commit on `main`.

As Blacksand vendors additional tools alongside T3 Code, per-release version-bump commits create recurring manual churn even when every strip rule, supply-chain gate, and zero-egress check passes unchanged. At the same time, automated local updates must not silently weaken the trust boundary:

1. Policy, strip rules, and allowlists must still be governed by hardware-signed `main` history and a clean verified working tree.
2. Users must understand explicitly when a channel floats versus when individual upstream releases receive maintainer approval.
3. Fresh installs and SSH hosts must still have a signed baseline and converge cleanly.
4. Security failures (forbidden endpoints, tripwire egress, unfamiliar outbound hosts, integrity substitutions, or upstream tag rewrites) must never be routed to an agent instructed to "fix rules".
5. Rule-drift handoffs from the desktop UI to an agent thread must enforce host/guest taint separation and progressive disclosure.

## Decision

### 1. Versioned channel policy (`pin.json` version 2)

`tooling/blacksand-t3/pin.json` gains schema `version: 2` while retaining strict validation for `version: 1` (required when verifying historical commits). Each channel in `version: 2` declares an explicit `mode`:

- **`floating`** — automatically tracks canonical soaked upstream release tags on the channel without per-release commits to `main`. Requires a hardware-signed `floor` (`{ ref, sha, evaluatedAt, leftOut }`) and optional `soakHours` (default `24`). The signed `floor` provides the fresh-install dependency baseline, the fresh-install fallback if newer upstream releases have drifted, and the minimum release floor.
- **`pinned`** — preserves ADR 0005's exact-release pin (`{ mode: "pinned", ref, sha, evaluatedAt, leftOut }`) when maintainer approval of each release is desired.
- **`held`** — emergency hold (`{ mode: "held", reason, floor? }`) stopping advancement past `floor` (or stopping all updates when `floor` is absent) via one hardware-signed policy change.
- **`disabled`** — refuses automatic updates on the channel (`{ mode: "disabled", reason? }`).

### 2. Explicit trust model for `floating` channels

In a `floating` channel, hardware-signed commits on `main` authorize **policy** (strip rules, optional features, `known-hosts.txt`, `security-overrides.json`, `known-resolutions.txt`, `floor`, and channel mode) rather than auditing each individual upstream release. Individual upstream candidates are admitted locally when they pass all deterministic gates:

- Verified signed `main` first-parent history and clean working tree across policy/build paths (`tooling/blacksand-t3/{bin,lib,pin.json}`, `src/trust/`, `.allowed_signers`) on every update, install, and activation path, snapshotting builder inputs directly from `git archive <verifiedHead>` to eliminate TOCTOU.
- Isolated build account enforcement (unattended floating updates are refused when `--unisolated-build` is active), serialized on a machine-wide builder lock (`~/.blacksand/t3/builder.lock`).
- Canonical release tag, minimum soak window (default 24 h), npm registry clock sanity, 24 h dependency release-age and tarball integrity gate against the SHA-keyed verified lockfile (`state/locks/<sha>.yaml`, or `floor`'s lockfile on fresh install).
- Strict strip-rule application and TypeScript typecheck.
- Blocking source host allowlist (`tooling/blacksand-t3/lib/known-hosts.txt`): any unfamiliar non-reserved host referenced in stripped source stops the build and escalates to `maintainer`.
- Post-build unsigned staging, forbidden-endpoint artifact scan, and packaged zero-egress network check on a disposable copy of the staged bundle (re-verifying the staged bundle digest before signing) **before** local macOS code signing.
- Durable owner-local monotonic release ledger (`state/ledger.json`) refusing upstream tag force-moves and silent downgrades, plus an owner-local activation receipt (`state/receipt.json`) binding upstream SHA, rules digest, content-based `policyDigest` (stable across unrelated `main` commits), and full-bundle artifact digest (rejecting escaping symlinks) revalidated before any reuse or activation.

These checks provide a bounded deterministic regression gate, not a human security audit of arbitrary upstream code.

### 3. Strict failure routing and taint-separated drift handoff

Update failures classify strictly into five routing classes:

| `needs` | Meaning | Worktree handoff? |
|---|---|---|
| `fix` | Strict strip-rule anchor drift, strict typecheck error, or pnpm pin mismatch | Yes (confirmation popover → fresh worktree off freshly fetched `origin/main`) |
| `wait` | Dependency or release younger than 24 h (`not_before` timestamp) | No (silent automatic retry after window) |
| `retry` | Transient network, registry, or rate-limit failure | No (silent backoff; never cached as permanent failure) |
| `owner` | Local machine issue (missing signing identity, clock skew, dirty/unverified clone, unisolated build) | No (local recovery action) |
| `maintainer` | Security escalation (forbidden endpoint, tripwire egress, unfamiliar outbound host, integrity substitution, unknown publish time, upstream tag rewrite) | Never (human maintainer investigation + hardware-signed PR) |

For `fix`-class drift, the updater writes a content-addressed drift capsule (`blacksand.drift/0.1`, id `dr_<26-char lowercase RFC 4648 base32>`) into owner-only shared state (`~/.blacksand/t3/state/drift/`) separating trusted `host` metadata from `tainted: true` `guest` evidence (upstream diffs, commit titles, compiler diagnostics) with Verdict-aligned byte caps (`L0: 0 B`, `L1: 2 KiB`, `L2: 8 KiB`, `L3: 64 KiB`). The optional, fail-open sidebar UI feature renders ready builds in theme green and `fix`-class holds in amber; clicking the amber button opens a confirmation popover that creates a new worktree off freshly fetched `origin/main` (the dev checkout's local `main` can lag; offline, it falls back to local `main` and the skill's `policyHead` ancestor check catches the stale base) and prefills a lean L0 prompt invoking `.agents/skills/t3-rule-drift/SKILL.md`.

### 4. Local provider advisories and multi-machine convergence

- Provider CLI version advisories are checked locally by the updater against the npm registry under a 4 h release-age and tarball integrity gate capped at `dist-tags.latest` (configurable via `BLACKSAND_T3_PROVIDER_MIN_AGE_HOURS`, decoupled from the 24 h gate enforced on T3 Code itself), written to `provider-versions.json` (and shared read-only with agent accounts), so the server never phones home on boot. (Note: for non-`pnpm-global` provider installers such as vendor self-updaters, the 4 h gate governs update advisories rather than pinning the external installer.)
- Headless hosts (`--role host`) accept canonical target version hints inside `update-requests/` markers (still re-verifying every local gate independently) and publish read-only `host-status.json` surfaced via server capabilities.

## Consequences

- Upstream releases on `floating` channels install automatically across desktop and SSH host machines with zero version-bump commits to `main`.
- Commits to `main` are needed only when strip rules, `known-hosts.txt`, `security-overrides.json`, `known-resolutions.txt`, channel modes/holds, or the rarely-bumped `floor` change — all still gated by hardware-signed merges.
- A strip-rule change can strand the `floor`: once the rules no longer apply at the floor's commit, a fresh install has no buildable baseline. Such a change raises the floor in the same PR (`blacksand t3 upgrade --channel <channel> --ref <tag> --no-install`, the only writer of `pin.json`). `blacksand t3 check --floor` applies the rules at every floor, and `.githooks/pre-push` runs it when a push changes the rules.
- External users running `blacksand-t3` verify signed policy using only `.allowed_signers` (no maintainer YubiKey required), receive automatic updates, and see clear "Update held · Installed version unchanged" messaging when upstream breaks a rule.
- Both desktop and host builds serialize on a machine-wide update lock, and worktree check runs never overwrite the runtime CLI shim or staged output.
