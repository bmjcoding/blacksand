# Contributing

Issues and pull requests are welcome. Follow the private reporting process in
[SECURITY.md](SECURITY.md) for vulnerabilities.

## The repository

| Path | What it is |
|---|---|
| `cli/`, `blacksand` | The `blacksand` (and `bs`) CLI commands (`status`, `plan`, `verify`, `t3`, `merge`, `push`) |
| `src/` | Shared core runtime, platform discovery, and commit trust checks (`src/trust/`) |
| `services/gateway/` | The gateway: the one service between sandboxes and vendors, tools and intranet, holding the owner's logins, with its signed policy, records, journal and Kill Switch |
| `tooling/blacksand-t3/` | blacksand-t3: builds T3 Code from upstream source with its calls home removed |
| `scripts/` | Test runner, property-test replayer, single-executable build, history/GitHub verifiers and `land-pr.ts` / `push-main.ts` |
| `docs/` | Architecture decisions and the threat model |

## Set up

You need Node.js 26 (not a later major), git, and [ShellCheck](https://www.shellcheck.net/) for shell
scripts. Run these commands once per clone:

```sh
npm ci                                # TypeScript, fast-check and esbuild, pinned, no install scripts
git config core.hooksPath .githooks   # typecheck, fast tests, ShellCheck, and two-key signing guard
```

## Build, lint and test

```sh
npm run typecheck    # tsc --noEmit, for src/, cli/, scripts/ and services/, then tooling/blacksand-t3's TypeScript tests
npm test             # the fast tier: a few seconds
npm run test:deep    # signed histories, installer runs, real timeouts, property sweeps
shellcheck -S warning path/to/script.sh
```

The pre-push hook runs the type check, the fast tests, ShellCheck on changed shell
scripts, and the two-key custody check (refusing non-hardware signatures on `main` and
hardware-key signatures on non-`main` branches).

A test file named `*.deep.test.*` is in the deep tier. Every other `*.test.*` file is in the
fast tier. [scripts/test.ts](scripts/test.ts) says what belongs where. Property tests use
fast-check, in `fuzz-*.ts` and `*-property.test.ts` files. They run a fixed seed in the fast
tier and a fresh one in the deep tier. A failure prints the seed and the command that replays
it ([scripts/fuzz.ts](scripts/fuzz.ts)).

Some gateway tests bind real Unix sockets the way an installation does, with each shared socket's directory in its own group.
They need the test user to belong to that many supplementary groups: one per egress listener plus the suspend and fetch
sockets, 4 for today's tests. With fewer, those tests skip with "needs N supplementary groups (see CONTRIBUTING)". A Mac
account is usually in enough groups already (`id -G`). On a fresh Linux user, add throwaway groups, then log in again so the
new list applies:

```sh
for i in 1 2 3 4; do sudo groupadd "bstest$i"; sudo usermod -aG "bstest$i" "$USER"; done
```

To build the single executable for this machine, run `node scripts/build-sea.ts --node PATH`.
Pass the official Node build from nodejs.org as PATH. The script checks it against the pinned
SHA-256 hash before writing `dist/blacksand`.

Changes under `tooling/blacksand-t3/bin/` or `tooling/blacksand-t3/lib/` also need a full
build: run `./blacksand t3 upgrade` (or `./blacksand t3 check --build`) on a Mac with the
build account. [Testing](tooling/blacksand-t3/docs/security/testing.md) describes the suite.

## Commits and sign-off

- One change per pull request, with the test that would fail without it.
- Describe what the commit changes.
- Sign every commit with an SSH or GPG key enrolled on your GitHub account (for example,
  your day-to-day 1Password SSH signing key). Never sign branch or PR commits with a
  hardware key listed in `.allowed_signers` (`blacksand-maintainer` or
  `blacksand-recovery`) — those keys are reserved strictly for final landings on `main`.
- Sign off every commit (`git commit -s`). The `Signed-off-by` line certifies the
  [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the
  change, or otherwise have the right to submit it under the project's MIT license.
  `scripts/land-pr.ts` and `scripts/check-dco.ts` refuse a pull request with any commit whose
  trailers have no `Signed-off-by` carrying its author's email. To add one to commits you've
  made, run `git rebase --signoff origin/main` and force-push your branch.
- State what each control does and where its protection ends.
- Never commit personal data, real hostnames, account IDs, tokens, or keys. Use the placeholders
  the docs use, such as `t3b-host`, `agent-claude`, `<owner>`, `example.com` and
  `123456789012`. Reproductions use fictional hosts, accounts and service names.

## How a change reaches `main`

Blacksand uses trunk-based development with signed PR branches and a hardware-signed final
gate on `main`. A machine running blacksand-t3 fast-forwards `main` only when every commit
along `main`'s `--first-parent` chain carries an SSH signature from a hardware key listed
in `.allowed_signers` and the repository has only the single genesis root.
[Self-update](tooling/blacksand-t3/docs/updates/self-update.md) describes the checks.

- **Open pull requests from a feature branch or a fork.** GitHub's `signed commits` ruleset
  requires signed commits on all branches (`~ALL`). Feature branches are signed with your
  day-to-day signing key (not listed in `.allowed_signers`).
- **Name branches `<type>/<description>`**, in lowercase with hyphens, where `<type>` is a
  conventional commit type: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`,
  `build` or `revert` (for example `feat/one-gateway` or `fix/login-timeout`). Branches are
  short-lived and always merge to `main`. The pre-push hook refuses any other branch name,
  including tool prefixes such as `t3/`. Deleting an old branch is still allowed.
- **Pull requests are landed locally with `blacksand merge` (`bs merge`) / `scripts/land-pr.ts`.** From any
  checkout of the repository, on any branch, the maintainer runs `blacksand merge [PR|BRANCH]` (or
  `node scripts/land-pr.ts --pr <n> --url git@github.com:<owner>/<repo>.git`, or `--branch <ref>`,
  with `--repo <clone>` when the pull request's objects are in another clone). GitHub and PR authors
  aren't trusted, so nothing is signed until every check that can run before signing has passed. The
  script pins the remote's `main` as the base and the PR head in one listing
  (both recorded as SHAs, never a branch that can move; a PR head that moved since `blacksand merge`
  checked it is refused), and:
  - checks the base as `main`: its only first commit is the genesis root, every first-parent commit is
    signed by a hardware key its first parent's `.allowed_signers` lists, and every `main` this clone
    already knows (`main`, `origin/main`) is in its history, so a remote serving an older or diverged
    `main` is refused;
  - checks the head: the same single root, a valid `pin.json` (checked upstream when it changes), the base
    as an ancestor, and every commit in `<base>..<head>` with a signature header, passing
    `scripts/check-dco.ts`, and **not** signed by a `.allowed_signers` hardware key. If `main` moved since
    the test, the base is no longer an ancestor of the head and landing refuses: update the PR branch onto
    the new `main`, run the test tiers again, then land;
  - makes a temporary detached worktree at the base, in a new private folder (mode 700) outside the
    repository, and runs `git merge --no-ff --no-commit <head>` there. Before signing, the index
    (`git write-tree`) must be exactly the head's tree and the files on disk the head's, file by file,
    preventing evil merges;
  - signs the `--no-ff` merge commit with the hardware maintainer key (`blacksand-maintainer`), then checks
    the commit itself: its tree is the head's, its parents are exactly the base then the head, and its
    signature is a key the base's `.allowed_signers` lists. It pushes the exact commit SHA through
    `scripts/push-main.ts`, which verifies the full `--first-parent` history (`scripts/verify-history.ts`)
    first. A commit that fails a check is never pushed;
  - removes the temporary worktree, whether it landed or not (if `git worktree remove` fails, only that
    worktree's own registration is deleted, never other worktrees').

  Your checkout is never switched, reset or updated: it may be dirty, and `main` may be checked out in
  another worktree. Your local `main` isn't moved either, so run `git pull` where it's checked out.
  `--no-push` signs and checks the merge commit and prints its SHA without pushing or moving any ref.
  After a push, the merged remote branch is deleted (only if it still points at the merged head), and the
  local one too if its tip landed, no worktree has it checked out, and it hasn't moved (`--keep-branch`
  keeps both). GitHub automatically marks the pull request **Merged** while preserving every PR commit
  and its signature on the second parent.
- **Signing with no terminal.** The maintainer key is a FIDO2 YubiKey (`sk-ssh-ed25519`), so signing asks
  for its PIN and a touch. In a terminal, `ssh-keygen` asks as usual. In a shell with no terminal, such as an
  agent's tool shell in the T3 app, `blacksand merge` refuses early unless you pass `--pin-file <file>`:
  the T3 app's secret card delivers the PIN as a one-use file, then the agent runs
  `blacksand merge <PR> --pin-file <file>` and you touch the YubiKey when it blinks. The file must be a
  regular file (not a symlink) you own, with no group or other permissions and at most 256 bytes; it's
  checked before use and deleted however the command ends. `ssh-keygen` reads it through
  [scripts/askpass-pin.sh](scripts/askpass-pin.sh) (`SSH_ASKPASS`), which answers only its PIN prompt and
  unlinks the file as it reads it, so the PIN is never in a command line, log or output and isn't left on
  disk during the touch. Where it stops: anything running as you could read the file until then.
- **GitHub's merge, squash, and rebase buttons aren't used for `main`.** GitHub signs web
  merges and squashes with its own OpenPGP `web-flow` key (refused by self-update), and
  GitHub rebase strips commit signatures. The `main write access` ruleset blocks web merges
  by restricting `main` pushes to the write deploy key.
- **`main` is never force-pushed or deleted.** Repository rules refuse both, and a tag can't be
  moved or deleted once it's pushed.
- **Check every push to `main`.** Direct pushes (such as key rotations or single-commit fixes)
  go through `scripts/push-main.ts`, which verifies `--first-parent` signatures from the
  genesis root, clean working tree, valid `pin.json`, fast-forward ancestry, upstream pin
  tags, and exact commit push + `main` readback
  ([keys and incidents](tooling/blacksand-t3/docs/security/keys-and-incidents.md#before-every-push-to-main)).

## Changes that need extra evidence

These files control what each machine trusts, what a build may contact, or what a sandbox may
do. Explain any change in the pull request. The maintainer reviews the evidence before landing
the change.

| File | What it controls |
|---|---|
| `.allowed_signers` | who may sign first-parent commits on `main`: the maintainer key and the recovery key |
| `src/trust/`, `scripts/verify-history.ts`, `scripts/land-pr.ts`, `scripts/push-main.ts` | how machines, local PR landings, and pushes verify first-parent signatures and custody |
| `package.json`, `package-lock.json`, `.npmrc` | the dev dependencies (TypeScript, Node's types, fast-check and esbuild), pinned with integrity hashes |
| `services/gateway/src/policy.ts`, `providers.ts`, `wire.ts`, `guard.ts`, `transport.ts`, `connect.ts` | what a sandbox may reach through the gateway, which vendor operations and request fields pass, and what a reply may carry |
| `services/gateway/src/grants.ts`, `runs.ts`, `records.ts`, `journal.ts` | how logins are held and refreshed, who may spend a run, and what is recorded and kept |
| `tooling/blacksand-t3/lib/rules.mjs`, `tooling/blacksand-t3/lib/features.mjs` | what is stripped and replaced, and which rules may be left out |
| `tooling/blacksand-t3/lib/overrides.json`, `tooling/blacksand-t3/lib/known-resolutions.txt` | security overrides, and non-registry dependency sources |
| `tooling/blacksand-t3/lib/pnpm.mjs` | the pinned pnpm and its digests |

For a T3 rule change, include the output of `blacksand t3 check` against the pinned release,
and say which upstream commit moved the code. For a new dependency, say what it's for and why
nothing already in the tree does it.

## Reporting security issues

Use **Report a vulnerability** in the repository's **Security** tab. Include the details listed
in [SECURITY.md](SECURITY.md).
