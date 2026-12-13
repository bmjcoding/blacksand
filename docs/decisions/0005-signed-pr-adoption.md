# 0005 · Signed pull requests, hardware-signed merges, and retiring the automated update signer

**Status:** Accepted (2026-12-12). Supersedes the automated evaluator/signer, no-branch rule, and `blacksand updates` pipeline in [0002](0002-ci-engine.md), [0003](0003-update-pipeline.md), and [0004](0004-morning-message-and-machine-reports.md).

## Context

Blacksand launched with a single-branch model where every commit pushed to `main` had to be signed directly with a hardware key listed in `.allowed_signers`, no feature branches or pull requests were allowed, and an automated CI evaluator/signer (`ci/signer/sign.sh` + `src/trust/evaluator.ts` + GitHub Actions workflows) was planned to watch upstream T3 Code releases and advance `tooling/blacksand-t3/pin.json`.

In practice, that model created two bottlenecks:

1. **Upstream drift:** heavy, slow automated evaluation pipelines and fragile GitHub Actions workflows caused `tooling/blacksand-t3/pin.json` to lag 12 days behind upstream nightly builds.
2. **Everyday git friction:** forbidding feature branches and pull requests broke trunk-based development and prevented agents or contributors from proposing reviewed changes cleanly.

## Decision

1. **Trunk-based development with signed pull requests and two-key custody:**
   - Work happens on feature branches and GitHub pull requests. Every commit on a PR branch must be signed with a day-to-day SSH signing key (e.g., 1Password SSH signing) and carry a `Signed-off-by` DCO trailer.
   - Branch commits must **never** be signed with a hardware key listed in `.allowed_signers`.
   - Only the maintainer lands changes onto `main`, using a local `--no-ff` merge commit signed by a hardware key in `.allowed_signers` (`blacksand merge` / `scripts/land-pr.ts`), with an automated evil-merge check (`git diff --exit-code <pr-head> HEAD`), full history verification (`scripts/verify-history.ts --first-parent`), push via the dedicated deploy key, and automatic branch cleanup.
2. **First-parent trust verification on `main`:**
   - `blacksand verify` and `blacksand-t3` self-update (`src/trust/history.ts`) verify every **first-parent** commit on `main` from the genesis root (`0671895645102e3ae5ff9d64437fbe0f8ea1a6e7`) against its first parent's `.allowed_signers`. Because every landing on `main` is a hardware-signed first-parent merge commit (or direct hardware-signed commit), PR branch commits never need hardware signatures while `main`'s root-of-trust guarantee remains intact.
3. **Retire GitHub Actions, the automated evaluator/signer, and `blacksand updates`:**
   - No GitHub Actions workflows live in `.github/workflows/`.
   - The automated evaluator (`src/trust/evaluator.ts`), cloud signer (`ci/signer/sign.sh`), and `blacksand updates` CLI flow are removed. Upstream T3 upgrades run on demand locally via `blacksand t3 upgrade` (~1 minute) and land through the same signed PR + hardware-signed merge path.
   - Owned CI (`ci/`) keeps its launcher, guest harness, and image scripts for `checks`, `deep`, and `build` jobs when enabled, without an automated pin-signing role.

## Consequences

- **Simpler trust code:** `src/trust/` verifies one uniform first-parent rule with no special-case evaluator key or pin-only diff exceptions.
- **Fast local iteration:** contributors and agents work on normal signed PRs while the maintainer's YubiKey remains the sole merge gate onto `main`.
- **Historical records preserved:** [0002](0002-ci-engine.md), [0003](0003-update-pipeline.md), and [0004](0004-morning-message-and-machine-reports.md) remain in `docs/decisions/` as historical context; their retired signer and update-pipeline components are no longer active.
- **Future CI automation:** if owned CI later monitors upstreams, it must open a pull request or emit an advisory report for owner review rather than signing commits directly onto `main`.
