# Keys, tokens and incident playbooks

> **Applies to:** the repository's maintainer, and every machine's operator. macOS
> details where noted.

## Keys and tokens

| Secret | What it can do | Where it lives | Rotation |
|---|---|---|---|
| Maintainer signing key (`blacksand-maintainer`) | sign any commit every machine takes, and the launch and key-change tags. Full authority, from the genesis root | the maintainer's hardware security key (`sk-ssh-ed25519`), used for Blacksand signing only, never for SSH logins or other repositories; its public half in `.allowed_signers` and on the maintainer's GitHub account as a signing key | planned: [rotate it](#rotating-the-maintainer-key); lost or stolen: the playbooks below |
| Recovery signing key (`blacksand-recovery`) | the same authority; used only for the commit that replaces a lost or compromised maintainer key | a second hardware security key (`sk-ssh-ed25519`, resident, PIN and touch required), a spare kept unplugged in a safe; its private half can't leave the device; its public half in `.allowed_signers` and on the GitHub account as a signing key, enrolled before launch | drilled before launch ([below](#the-recovery-drill)); replaced in a commit it signs, or the maintainer key signs, when its storage is in doubt |
| Push key (the repository's one write deploy key) | push `main` and tags to GitHub. It can't sign anything machines take | outside the signing key's custody: a separate password-manager vault or a separate hardware authentication key, installed only on the maintainer's publishing clone | remove the deploy key in **Settings → Deploy keys**, add a new one; never two write keys at once |
| Evaluator key, evaluator App | none at launch. No evaluator key is listed in `.allowed_signers`, and pins are signed by the maintainer | not created | enabling automated pins later is a separate decision; [the evaluator's bounds](../updates/evaluator.md) and the two evaluator playbooks below apply then |
| SSH key agent accounts accept | log in to every agent account | your SSH agent; its public half in root's `/etc/ssh/blacksand/authorized_keys/<account>` on each machine | rerun `sudo tooling/blacksand-t3/scripts/add-agent-account.sh <account> --key <new.pub>` for every account; the file is rewritten |
| Claude Code token (`claude setup-token`) | use your Claude subscription from that agent account | `~/.blacksand/t3/server.env` in the agent account (owner only) | yearly: `claude setup-token`, then `/usr/local/libexec/blacksand/set-claude-token`; switch the environment off and on; revoke the old token |
| Codex login | use your OpenAI account from that agent account | `~/.codex/auth.json` in the agent account | `codex logout`, `codex login` |
| GitHub CLI login (yours) | read a private repository; with `workflow` scope, change workflows; with admin rights, change rulesets and deploy keys | your account only, never an agent account | revoke at GitHub → Settings → Applications when you rebuild a machine |
| GitHub account (the maintainer's) | change rulesets, deploy keys and signing keys; revoke a stolen push key | the account, with a hardware security key or passkey as its second factor; never shared with the signing key | change the password and revoke sessions in the playbooks below |
| `state/github-token` (optional) | nothing. It is a fine-grained token with no permissions, used only for the advisory API's rate limit | the clone's `state/`, mode 600 | replace the file |
| Apple Development certificate (macOS) | sign apps that your Keychain treats as T3 Code (blacksand) | 1Password item "Blacksand T3 code signing"; `state/signing.keychain-db` on each Mac | yearly ([signing](../install/signing-macos.md#renewal)) |
| Tailscale node keys | be a device in your tailnet | each machine; the host's has key expiry disabled | remove the device in the admin console and re-join |
| Tailnet Lock keys and disablement secrets | sign devices in; turn the lock off | each signing node; secrets in your password manager | `tailscale lock revoke-keys` ([Tailscale](../networking/tailscale.md#tailnet-lock-optional)) |
| Phone sessions | act as that agent account's server | the paired phone | revoke in the desktop app: the environment → **Settings → Sharing & access → Authorized clients** |
| Admin passwords, FileVault recovery keys | everything on that Mac | your password manager | change in System Settings |

Rules that apply to all of them:

- No GitHub token with `workflow` scope on an agent account. LiteLLM's malicious release
  came from stolen GitHub CLI tokens, and GhostAction used stolen tokens to push
  workflows that read repository secrets. Your own account may keep `workflow` scope,
  but not `delete_repo`. Rotate it when you rebuild a machine.
- Secrets stay out of command arguments and logs. `set-claude-token` reads a hidden
  prompt and stores an owner-only file. The server exports its Claude token to the
  processes that need it. The advisory token uses one-shot file handoffs. CI supplies
  credentials through step environment variables. Code running as the receiving
  account can read its credentials.

Custody keeps signing and pushing apart: whoever takes the push key can't sign a
commit machines take, and whoever takes the maintainer key can't push it without the
push key. A recovery push needs neither: from a clean machine and the GitHub account,
remove the old deploy key and add a new one.

### Before every push to `main`

Push only through `scripts/push-main.ts`, run from a checkout at the last commit you
verified (or an installed verifier), never from the candidate itself:

```sh
node <trusted checkout>/scripts/push-main.ts --repo <publishing clone> --url git@github.com:<owner>/<repo>.git \
  --github <owner>/<repo> --github-id <repository id> --push-key <push key>.pub --root <genesis root SHA> [--tag <name>]
```

It names one destination (`--url`), which it lists, pushes to and reads back. It refuses if
any URL rewrite in git's configuration could send it elsewhere, and doesn't follow tags. It
captures the publishing clone's HEAD once and checks that exact commit
(`scripts/verify-history.ts`):
- its only first commit is the genesis root;
- every commit is signed by a key its first parent lists;
- the working tree is the commit's;
- `pin.json` is a regular file holding a valid pin;
- it fast-forwards the destination's `main`.

Only when all of that passes does it check, with its own code on the commit's pin blob, that
each tag the pin names still names its commit upstream. A tag must be a signed tag object of
that commit itself, by a full-authority key the commit's `.allowed_signers` lists. Right
before the push it reads the repository back from GitHub (`scripts/check-github.ts`): its id,
rulesets and one write key. Then it pushes those exact objects (`<commit>:refs/heads/main`,
`<tag object>:refs/tags/<name>`, atomically, with no hooks), so a ref that moved after the
checks changes nothing, and reads the whole ref set back.

The first push is `--launch`, which takes what you recorded (the checkpoint, the tag object,
the maintainer key's fingerprint and the commit identity). It refuses unless the destination
is empty, and leaves exactly `main` and the launch tag.

After the push, CI's `history` job checks `main` again, with the verifier as it is at the
repository variable `BLACKSAND_VERIFIER_COMMIT` (a published checkpoint). A push can't change
that verifier, but it can change the workflow that runs it, so the job is only as independent
as the reviewed `ci.yml`. The `checks` job's `pin-check` runs the pushed tree's own code,
which tests that code rather than vouching for it. Both are detection, too late to stop a
machine fetching the commit, which is why the check before the push is the gate.

GitHub's `required_signatures` checks that GitHub can verify a commit's signature against
keys enrolled on the account. It knows nothing of `.allowed_signers`, of which keys are
maintainer, recovery or evaluator, or of tag signatures, and a commit it verified once can stay
verified after its key is removed. Those are the checks above, and every machine's.

### Rotating the maintainer key

Machines read `.allowed_signers` from each commit's first parent, and GitHub accepts a
commit on `main` only when it's signed by a key enrolled on the account
(`required_signatures`). Each change to the list gets its own signed tag, for people:

1. Make the new key on the new hardware key, and add it to the GitHub account as a
   signing key **before** anything is pushed.
2. Commit A, signed with the **old** key, adds the new key's line
   (`blacksand-maintainer namespaces="git" sk-ssh-ed25519@openssh.com …`). Tag it with a
   signed tag made with the old key, and push A and its tag with
   [`push-main.ts --tag`](#before-every-push-to-main).
3. Commit B, signed with the **new** key, removes the old key's line. Tag it with a signed
   tag made with the new key, and push B and its tag the same way. Every machine takes A
   (signed by a key A's parent lists), then B (signed by a key B's parent, A, lists).
   After B, nothing the old key signs is taken.
4. Remove the old key from the GitHub account, and publish the new fingerprint and B as
   the checkpoint on [verify.blacksand.run](https://verify.blacksand.run/).

### The recovery drill

Before launch, and after any change to the rules or the keys, rehearse a recovery on a
throwaway repository with synthetic history (including a valid `pin.json`) and the six
rulesets from `.github/rulesets.json`, with its own deploy key, never the real push key.
Two authorities judge each push, and the drill checks each separately:

- **Blacksand's check** (`scripts/verify-history.ts`): a `blacksand-recovery` commit,
  signed with the spare hardware key from the safe, that replaces the maintainer key passes, a commit by the new key after it
  passes, and a commit by the replaced key after it is refused, even though it's signed.
- **GitHub's rules**: they accept a commit signed by any key enrolled on the account, so
  the replaced key's commit is accepted until that key is removed from the account, and
  refused once it is. Branches other than `main`, a moved or deleted tag, and a push by
  anything but the deploy key are refused throughout.

Then delete the throwaway repository. `scripts/verify-history.deep.test.ts` runs
Blacksand's side of the drill.

### Why SSH signatures, not Sigstore

Machines check signatures offline with `ssh-keygen`, against the list in the history
itself (`src/trust/`), and refuse OpenPGP and X.509 signatures by design. Keyless
Sigstore signing would add an online dependency and record the signer's identity in a
public transparency log for good. A hardware-backed SSH key gives the same
key-never-leaves-the-device property without either.

### The public root

The public repository starts with a reviewed milestone history. Its genesis root
lists only `blacksand-maintainer` and `blacksand-recovery` and is signed by the
maintainer key. The launch checkpoint carries forward the last reviewed pin
with the synthetic device lock root renamed and the lock digests recomputed.
The root SHA, the two keys and the checkpoint are published on
[verify.blacksand.run](https://verify.blacksand.run/).

If the root ever turns out to hold private data or a full-authority key that shouldn't
be there, a forward fix leaves that in the first commit for good. Then the repository is
deleted and replaced, following GitHub's guidance on removing sensitive data; a new root
is cut and published with an incident notice that supersedes the old checkpoint; and
every install is anchored again by hand ([cloning](../install/clone.md)).

The principal `blacksand-evaluator` is restricted to pin-only commits and is absent
from the launch signer list.

## Playbooks

### The evaluator key leaked

Only once an evaluator key is listed again (none is at launch). A leaked evaluator key can pin a real, newer upstream release whose new dependencies
have aged or pass the machines' own fast lane. Every machine still checks the tag
against upstream, re-derives the gates, and builds, scans and smoke-tests the release.

There is one pin publisher at a time, and its key lives in that publisher's store only:
the operator's own signer reads it from its parameter store ([signer](../../../../docs/ci/signer.md)),
and `evaluate.yml` from the `evaluator` environment's `BLACKSAND_EVALUATOR_SIGNING_KEY`
secret, only if that workflow is the one publishing.

1. Turn the active publisher off (the signer's `publish` switch, or
   `BLACKSAND_EVALUATOR_PUBLISH`). Generate a new key pair (`ssh-keygen -t ed25519 -C
   blacksand-evaluator -f <scratch path>`) and put the private key in **that publisher's
   store only**. Check the other store holds no evaluator key (no secret in the `evaluator`
   environment, or no parameter), without printing a value. Delete the private key file.
2. In a maintainer-signed commit, replace the `blacksand-evaluator` line in
   `.allowed_signers` with the new public key, tag it with a signed tag, and push both with
   [`push-main.ts --tag`](#before-every-push-to-main). From the next commit on, the old key
   signs nothing machines take. Then turn the publisher back on.
3. Review the `Pin … to …` commits since the leak could have happened. If a pin looks
   wrong, sign a commit that sets `pin.json` to a release you trust. A maintainer pin
   replaces whatever the evaluator pinned, and machines build it, whether it moves the
   release up or down. An evaluator commit that breaks the commit-shape rules also
   blocks later commits. In that case, follow
   [refused-history recovery](../updates/self-update.md#limits). Temporarily allow the
   force-push, remove the refused history, and restore the ruleset. Then check each
   machine's trusted history before restarting updates.
4. Find how it leaked. Check recent workflow changes and runs, and who had push
   access or `workflow`-scope tokens.

### The maintainer key is lost

The hardware key is gone or broken, and nothing suggests anyone else used it: no commit
on `main` you didn't sign.

1. Retrieve the spare hardware key that holds `blacksand-recovery` from the safe, and
   plug it in with no other security key attached. With an `ssh-keygen` that supports
   security keys (Homebrew's OpenSSH on macOS; `ssh-keygen -K` rebuilds the key's handle
   from the device if it's missing), sign one commit with `blacksand-recovery` that
   replaces the lost key's line in `.allowed_signers` with a new `blacksand-maintainer`
   key, made on a new hardware key (`ssh-keygen -t ed25519-sk -O resident -O
   verify-required -C blacksand-maintainer`). Then unplug the spare and return it to the
   safe.
2. Add the new key to the GitHub account as a signing key, before anything is pushed.
3. Tag the commit with a signed tag made with the new key, and push both with
   [`push-main.ts --tag`](#before-every-push-to-main) from the publishing clone.
4. Remove the lost key from the GitHub account. Publish the new fingerprint and
   checkpoint on [verify.blacksand.run](https://verify.blacksand.run/).

Machines take the rotation like any other signed commit: the recovery key is in the list
its parent has.

### The maintainer key is stolen, or a hostile signed commit landed

Someone else can sign as the maintainer, or already has. A signed commit runs on every
machine at its next update, so this is about the machines as much as the key.

1. **Stop the pushes.** From the GitHub account, on a clean machine, remove the write
   deploy key, revoke the account's other sessions and tokens, and check its signing
   keys: remove the stolen key, so GitHub refuses what it signs too. Remove the evaluator
   App's installation if there is one.
2. **Stop machines taking new commits.** Self-update runs whenever `update` or `poll`
   runs: from the scheduled job, a host's update requests, the update button,
   **Update everything**, or by hand. On each machine, run `blacksand t3 unschedule`,
   and don't use any of the others.
3. **Publish an incident notice** on [verify.blacksand.run](https://verify.blacksand.run/):
   the last known-good full SHA, where the history forked from it, and the commits
   affected.
4. **Make a clean publisher.** On a clean machine, make a new push key and a new
   publishing clone, add the key as the repository's only write deploy key, and check with
   `node scripts/check-github.ts --repo <owner>/<repo> --id <id> --push-key <new key>.pub`
   (from a trusted checkout) that it's the only one and that the rulesets are as they must
   be. Make the replacement maintainer key on a new hardware key, and enroll it on the
   GitHub account as a signing key before anything is pushed.
5. **Repair `main`** from that clean publisher, with the recovery key, on top of the last
   known-good commit. Check every commit since that one, and the tree, from trusted code
   before signing.
   - If the recovery key's authority is intact (the hostile commits didn't remove it from
     `.allowed_signers` or change `src/trust/`), sign a commit with it that replaces the
     stolen key, revert the hostile changes in signed commits, and push them as an ordinary
     fast-forward with a signed tag.
   - If not, build the repair on the last known-good commit itself: a recovery-signed
     rotation, and a signed tag of it. Lift the "main history lock" ruleset for `main` only,
     and push with `push-main.ts --repair --expect-remote <main as it is now> --last-good
     <SHA> --tag <repair tag>`. That replaces `main` only if it's still what you expected,
     and only with a commit whose history holds the last good one. Then restore the ruleset
     at once, and read every ruleset back with `check-github.ts`.

   Publish the repair tag's commit as the new checkpoint.
6. **Treat every machine that ran a hostile commit as compromised.** A new key doesn't
   make it trustworthy again. Rebuild each one from a fresh clone anchored to the
   published checkpoint ([cloning](../install/clone.md)), and rotate what it held: agent
   tokens, the signing certificate, GitHub logins and Tailscale keys. A machine that
   never fetched past the last known-good commit only needs its schedule back.
7. Reschedule (`blacksand t3 schedule`) once `main` is clean and the new checkpoint is
   published.

### A machine was lost or stolen

FileVault protects the encrypted volume until it's unlocked at boot. A screen lock
restricts interactive access but doesn't relock the mounted volume, and running
processes keep access. Revoke credentials right away, even if the stolen Mac was
screen-locked.

1. Remove it from your tailnet (**admin console → Machines → … → Remove**). With
   Tailnet Lock, if it was a signing node, run `tailscale lock revoke-keys` from
   another signing node.
2. Revoke the GitHub CLI login and any tokens it held. If it was the publishing clone's
   machine, remove the push key (the deploy key) too. If it held a signing key in a file,
   rather than on a hardware key, follow
   [the maintainer key is stolen](#the-maintainer-key-is-stolen-or-a-hostile-signed-commit-landed).
3. Revoke its provider tokens (Claude, Codex) and its phone sessions.
4. If it held the SSH key agent accounts accept, rotate it on every remaining machine.
5. If it was a desktop with an `--allow-from` entry on the host, rerun
   `add-agent-account.sh` with the replacement's addresses, or with `--tailnet-only`.
6. Lock it or erase it remotely through Find My, if it's enrolled.

### An upstream release or npm package is compromised

The 24-hour age gate exists for this case. It gives the registry and security
researchers time to find and pull a hijacked version before any machine installs it.
It doesn't guarantee they will, so the alert job keeps checking what's already pinned.

1. **Stop update activity if the bad version may be pinned.** Run `blacksand t3
   unschedule` on each machine. Until the pin is clean, don't run `update` or `poll`,
   and don't press the update button or **Update everything**. Unscheduling alone
   doesn't disable those.
2. **Check what's pinned.** Read `pin.json` and the release's lockfile at the pinned
   commit. The alert job opens a `[security]` issue for a malicious-package advisory
   once OSV or GitHub's database lists it.
3. **Pin away from it.** For a bad upstream release, sign a commit that sets
   `pin.json` to the last good release; machines build it even though it's older. For
   a bad dependency that upstream still uses, add a security override to a fixed
   version ([fast lane](../updates/fast-lane.md#security-overrides)), or hold the pin
   where it is.
4. **Roll back a machine that installed it.** Run `blacksand t3 rollback` to go back
   one build. Then treat that machine's account as exposed, and rotate the tokens it
   could read. For a malicious install script, treat the build account as exposed
   too.
5. Reschedule once a clean pin is on `main`.

### A vulnerability report arrives

Reports come through GitHub's private vulnerability reporting
([SECURITY.md](../../../../SECURITY.md)).

1. Acknowledge within 7 days.
2. Reproduce it on the current `main`. Decide severity by what an attacker needs
   beforehand, against the [threat model](threat-model.md).
3. Fix it in a private fork from the advisory, with a test that fails without the
   fix. Land it as a maintainer-signed commit.
4. Online machines take the fix at their next scheduled check, once it verifies and
   builds. Publish the advisory once the fix is on `main`, and credit the reporter if
   they want that.
5. If it's upstream's bug, not blacksand-t3's, help the reporter take it to upstream.

### The evaluator App key leaked

Only once an evaluator App is set up again (none is at launch). Disable the evaluator, cancel unfinished runs and retain the environment and branch
protections. Revoke the App key and outstanding installation tokens. Review changes
to main: Contents write can alter repository scripts as well as pins; the installed
verifier still refuses unsigned/untrusted history and non-pin evaluator commits.
The credential job runs no repository script, so App-written scripts have no route
to its signing key through the reviewed four-job flow. Assess both automation keys
for a shared compromise before resuming. Restore trusted contents and provisioning,
then opt in again; never restore repository-wide signing secrets or remove the
writer/history protections as rollback. The maintainer can publish independently checked
pins manually while the evaluator is stopped.
