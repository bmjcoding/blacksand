# Self-update and commit trust

> **Applies to:** every role, macOS and Linux. Code:
> `src/trust/check.ts`, `src/trust/history.ts`, `tooling/blacksand-t3/lib/selfupdate.mjs`,
> `tooling/blacksand-t3/lib/git.mjs`, `tooling/blacksand-t3/lib/pin.mjs`. Tests:
> `src/trust/trust.test.ts`, `tooling/blacksand-t3/test/self-update.deep.test.mjs`,
> `tooling/blacksand-t3/test/commit-trust.deep.test.mjs`,
> `tooling/blacksand-t3/test/git-isolation.deep.test.mjs`.

Before it builds, every update fast-forwards the clone to origin's `main` while holding
the update lock. That's how a rule fix or new `pin.json` landed on `main` reaches every
machine. Signature checks stop someone who gets into the GitHub account from pushing code
that machines run.

## Shared verifier and records

Both the production updater and direct pre-build `verifyHead` call `src/trust/check.ts`.
There is no second history verifier.

Current checks record the verified tip in `.git/blacksand-trust-v1-verified`. Without a
current record on `main`'s `--first-parent` chain, verification starts from the genesis
root. A `HEAD` changed during verification is refused and not recorded. Isolated build
snapshots preserve `tooling/blacksand-t3` and `src/trust` so the same runtime imports
work in the worker.

## Which commits are taken

Every commit along `main`'s `--first-parent` chain must carry exactly one SSH signature
from a hardware key listed in `.allowed_signers` **as that commit's first parent has the
file**, never as the commit itself would have it. Every commit in the reachable history
must share the single genesis root.

- **Trunk-based PR merges (`--first-parent`).** Pull request branches may contain commits
  signed with a contributor's or maintainer's day-to-day signing key (such as a 1Password
  SSH key, not listed in `.allowed_signers`). When the maintainer lands a PR locally with
  `scripts/land-pr.ts`, the resulting `--no-ff` merge commit on `main`'s first-parent line
  is signed with the maintainer's hardware key (`blacksand-maintainer`), cryptographically
  vouching for the exact merged tree.
- **Key changes take effect on the next commit.** Only a hardware-signed first-parent commit
  can change `.allowed_signers`, and the change applies from the next first-parent commit
  on. A removed key cannot sign anything after the commit that removes it.
- **No foreign histories.** Self-update refuses any history with more than one root commit
  (`git rev-list --max-parents=0`), blocking merges of unrelated histories.
- **SSH keys only.** OpenPGP and X.509 signatures are refused outright — including GitHub's
  Web UI Merge / Squash commits (signed with GitHub's OpenPGP `web-flow` key).
- **Exact commit fast-forward.** Self-update verifies the fetched `FETCH_HEAD` commit ID
  once and fast-forwards to that exact commit ID.
- **Rewritten or unsigned history is refused.** Self-update refuses any `origin/main` that
  does not advance this clone's first-parent history, leaves the clone untouched, and sends
  a notification.

`.allowed_signers` lists two principals, both hardware-backed SSH keys with full authority:
`blacksand-maintainer` and `blacksand-recovery`
([keys](../security/keys-and-incidents.md)).

## A fresh clone

If self-update didn't bring a commit, `update` runs the same checks on `HEAD`
(`verifyHead`) before building or installing from `pin.json`. Trust comes from the history,
never from `HEAD`:

- Verification starts from the last commit recorded in `.git/blacksand-trust-v1-verified`,
  or from the genesis root if none is recorded. The genesis root must be signed by a key
  in its own `.allowed_signers`.
- `update` refuses a shallow or incomplete clone with "make a full clone
  (`git fetch --unshallow`)".
- Until verification passes, `update` builds nothing and says why. On a first install,
  `install.sh` stops there ([cloning](../install/clone.md#what-the-first-run-checks)).
- An explicit `--ref` is your choice and bypasses `pin.json`.

## Fetching

- `origin` must be one github.com repository URL (`https://github.com/…`,
  `git@github.com:…` or `ssh://git@github.com/…`). Self-update fetches over HTTPS so it
  never waits on an SSH-agent prompt. Only an exact canonical
  `https://github.com/<owner>/<repo>.git` origin may use the maintainer's existing GitHub
  CLI login through the fixed self-fetch credential helper.
- Self-update reads the URL from the clone's own `.git/config`, ignoring global/env
  `insteadOf` rewrites.
- Every git call against github.com goes through `tooling/blacksand-t3/lib/git.mjs`, which
  restricts `GIT_ALLOW_PROTOCOL=https`, drops global/system config and `GIT_*` overrides,
  disables prompts, and enforces per-operation deadlines.
- Self-update checks the clone's own `.git/config` before fetching and refuses URL rewrites,
  `http.*`, `credential.*`, proxies, transport programs, `protocol.*.allow`, or partial
  clones ([troubleshooting](../troubleshooting.md#self-update)).
- The upstream mirror belongs to the build account (`_blacksand-build`). Only that account
  fetches into the mirror or reads from it. The owner's reads (metadata, and one tracked
  file at a time for `blacksand t3 drift file --source`) run as that account through
  sudo, in a fixed set of argument forms, with `--no-lazy-fetch`.

## Limits

- **A refused commit stops updates.** Someone who can push to `main` can push an unsigned
  or untrusted commit; machines refuse it, keep building the pin they have, and notify
  "self-update refused" until the commit is removed via guarded repair
  ([keys and incidents](../security/keys-and-incidents.md#the-maintainer-key-is-stolen-or-a-hostile-signed-commit-landed)).
- **A leaked maintainer or recovery key can sign anything.** Either hardware key has full
  authority and can edit `.allowed_signers`. Keeping both on hardware keys with touch/PIN,
  separating PR branch signing onto a day-to-day key, and keeping push access on a separate
  deploy key prevents any single compromised key from compromising `main`.
- **The update lock passes to the rerun after a self-update on fd 3**
  (`BLACKSAND_T3_LOCK_FD`).
