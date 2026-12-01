# Cloning and checking the clone

> **Applies to:** every role, macOS and Linux.

## Where to clone

Any path works, except that on a host the clone must be outside `~/Documents`,
`~/Desktop` and `~/Downloads`. The host's updater is a LaunchDaemon, and macOS
privacy controls block daemons from those folders. Make the parent folder, then clone
with the block below, from that folder, rather than with a plain `git clone`:

```sh
mkdir -p ~/src && cd ~/src
```

The repository is `https://github.com/bmjcoding/blacksand.git`. The block clones it in
full, never with `--depth`: the first build checks the whole history, and it refuses a
shallow clone with "make a full clone (git fetch --unshallow)".

## Put it at the commit you trust

A clone holds whatever `main` points to when you clone it, and nothing in it can vouch
for itself: a clone of a lookalike repository would print the same reassuring output.
A normal `git clone` also checks files out straight away, which runs this machine's git
hooks and filters on files nobody has checked yet. So clone without checking anything
out, check the history as objects with your system's own `git` and `ssh-keygen`, and
only then check out the commit you checked, against values published outside GitHub at
**[verify.blacksand.run](https://verify.blacksand.run/)**, a site with its own account
and login (the page has this same block):

- the **genesis root**: the full SHA of the repository's first commit;
- the **genesis signers**: the exact `.allowed_signers` file that commit holds, with the
  fingerprints of its two keys, `blacksand-maintainer` and `blacksand-recovery`. These
  are the only keys with full authority from the start; a pin-only evaluator key, if one
  is ever added, is listed separately;
- the **checkpoint**: the full SHA of a known-good later commit, updated on key changes
  and major milestones.

For reference, the values when the repository was published (the page is the
authority, and newer checkpoints are only there):

| Value | At publication |
|---|---|
| Genesis root | `<genesis root SHA: filled in by Commit 2>` |
| `blacksand-maintainer` | `<maintainer key fingerprint: filled in by Commit 2>` |
| `blacksand-recovery` | `<recovery key fingerprint: filled in by Commit 2>` |

Don't judge a commit by its author, subject or changed files, because anyone can
write those. First set the two SHAs from the page, and download the signers file, byte
for byte, into a folder only you can read. The download takes only a direct answer from
the page itself, over HTTPS with its certificate checked: a redirect, to anywhere, or
any answer but 200 leaves `BLACKSAND_SIGNERS` unset, so the next step stops.

<!-- setup:begin -->
```sh
export BLACKSAND_ROOT=<genesis root SHA from verify.blacksand.run>
export BLACKSAND_CHECKPOINT=<checkpoint SHA from verify.blacksand.run>
BLACKSAND_SIGNERS_DIR=$(mktemp -d) && chmod 700 "$BLACKSAND_SIGNERS_DIR"
unset BLACKSAND_SIGNERS
if code=$(curl -q -sS --proto '=https' --max-redirs 0 -o "$BLACKSAND_SIGNERS_DIR/genesis.allowed_signers" -w '%{http_code}' https://verify.blacksand.run/genesis.allowed_signers) && [ "$code" = 200 ]; then
  export BLACKSAND_SIGNERS="$BLACKSAND_SIGNERS_DIR/genesis.allowed_signers"
else
  echo "the signers file wasn't answered directly (HTTP ${code:-none}): stop here" >&2
fi
```
<!-- setup:end -->

Then, from the folder the clone goes in (it makes `blacksand`, which mustn't exist yet):

<!-- bootstrap:begin -->
```sh
(
  set -eu
  : "${BLACKSAND_ROOT:?}" "${BLACKSAND_CHECKPOINT:?}" "${BLACKSAND_SIGNERS:?}"
  url=${BLACKSAND_REPO_URL:-https://github.com/bmjcoding/blacksand.git}
  dir=${BLACKSAND_DIR:-blacksand}
  # One git and one ssh-keygen, named by absolute path, given only the variables
  # below: none of this shell's environment (no GIT_* override of any kind), none
  # of this machine's git configuration, and no hooks, templates or fsmonitor.
  git_bin=${BLACKSAND_GIT:-$(command -v git)}
  keygen=${BLACKSAND_SSH_KEYGEN:-$(command -v ssh-keygen)}
  case "$git_bin$keygen" in /*/*) ;; *) echo "git and ssh-keygen must be absolute paths" >&2; exit 1 ;; esac
  g() { /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" LANG=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 "$git_bin" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
  work=$(mktemp -d) && chmod 700 "$work"
  test ! -e "$dir"
  g clone --quiet --no-checkout --template= "$url" "$dir"
  cd "$dir"
  test "$(g rev-parse --is-shallow-repository)" = false
  # The fetched tip and the checkpoint each have exactly one first commit, the
  # published root, and the checkpoint is on the tip's history.
  tip=$(g rev-parse --verify "HEAD^{commit}")
  test "$(g rev-list --max-parents=0 "$tip")" = "$BLACKSAND_ROOT"
  test "$(g rev-list --max-parents=0 "$BLACKSAND_CHECKPOINT")" = "$BLACKSAND_ROOT"
  g merge-base --is-ancestor "$BLACKSAND_CHECKPOINT" "$tip"
  # The root lists exactly the published keys, as a regular file, and one of them signed it.
  test "$(g ls-tree "$BLACKSAND_ROOT" -- .allowed_signers | cut -c1-11)" = "100644 blob"
  g cat-file blob "$BLACKSAND_ROOT:.allowed_signers" > "$work/root.allowed_signers"
  test -s "$BLACKSAND_SIGNERS"
  cmp -s "$work/root.allowed_signers" "$BLACKSAND_SIGNERS"
  g -c gpg.format=ssh -c gpg.ssh.program="$keygen" -c gpg.ssh.allowedSignersFile="$BLACKSAND_SIGNERS" \
    verify-commit "$BLACKSAND_ROOT"
  # Only now are files written: the checkpoint's.
  g checkout --quiet -B main "$BLACKSAND_CHECKPOINT"
  test "$(g rev-parse HEAD)" = "$BLACKSAND_CHECKPOINT"
  status=$(g status --porcelain --untracked-files=all)
  test -z "$status"
  rm -rf "$work"
  echo "anchored at $BLACKSAND_CHECKPOINT in $(pwd)"
)
```
<!-- bootstrap:end -->

It prints `Good "git" signature for blacksand-maintainer`, then `anchored at` with the
checkpoint and the clone's folder. Stop on any error, and treat that clone like one that
doesn't match what was published: delete it. The checkpoint's SHA pins every file and
every commit before it, so from here on the clone's own code may run: `cd blacksand`,
and `./blacksand verify` checks every commit from the root to `HEAD`, and prints the root
and the keys' fingerprints, which should match the page. Never run `./blacksand verify`
on a clone you haven't anchored this way to decide whether to trust it: it reports what
the clone says about itself.

From then on, the updater verifies newer signed commits and moves to them itself
([self-update](../updates/self-update.md)). To put a machine you already run back at a
commit you recorded on it ([rebuilding](../getting-started/rebuilding.md)), use that
SHA as `BLACKSAND_CHECKPOINT` in a new clone.

## The clock

blacksand-t3 measures dependency ages by this machine's clock. Before an update
relies on an age, it compares the clock with the `Date` header of an HTTPS response
from the npm registry. A clock more than 10 minutes ahead holds the update. On
macOS, keep **System Settings → General → Date & Time → Set time automatically** on.
On Linux, keep network time on.

## What the first run checks

Before its first build, `install.sh` verifies the clone's history itself. It checks
every commit's signature, starting from the clone's first commit. It also checks
the gates of every evaluator pin ([self-update](../updates/self-update.md#a-fresh-clone)).
That takes about 13 ms per commit on a recent Apple-silicon Mac, roughly two minutes
per 10,000 commits. Later runs start from the recorded result. If the check stops
the run, `install.sh` builds and schedules nothing, and it names one of these cases:

- `held` means a dependency is under 24 hours old, a dependency has a red flag the
  maintainer hasn't approved, or the clock is ahead. Fix the clock, or wait until the named
  dependency is old enough. A red flag waits for the maintainer: they approve that exact
  version in `lib/dependency-approvals.json`, or sign a pin past it, with a signed
  commit ([dependency approvals](../updates/dependency-approvals.md)). Then rerun
  `tooling/blacksand-t3/install.sh --role …`.
- `skipped` means npm, GitHub or upstream wasn't reachable. Rerun.
- `refused` means the check found a problem. For a shallow clone, run
  `git fetch --unshallow` and rerun. Otherwise stop, and treat it like a clone that
  doesn't match what you recorded.

## Origin and pushing

Keep `origin` a github.com URL, in one of the forms `https://github.com/…`,
`git@github.com:…` or `ssh://git@github.com/…`. Self-update fetches only that
repository, over HTTPS, without logging in. It never fetches an origin that's an SSH
host alias, such as `git@github-work:…`. A machine with that kind of origin never
takes new commits or pins.

To push from a clone over SSH, set a push URL. You can use your SSH host alias in
place of `github.com`.

```sh
git remote set-url --push origin git@github.com:<owner>/blacksand.git
```

Don't add `url.*.insteadOf`, `pushInsteadOf`, `http.*`, `credential.*`, proxy or
transport settings to the clone's own `.git/config`. Self-update refuses to fetch
while any are set ([self-update](../updates/self-update.md#fetching)). It ignores
rewrites in your global `~/.gitconfig` rather than refusing them.
