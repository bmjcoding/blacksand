# The signer *(historical — retired)*

> **Superseded by [decision 0005](../decisions/0005-signed-pr-adoption.md).** The automated
> signer (`ci/signer/sign.sh`) and evaluator pin-moving flow were removed; upstream upgrades
> now land through signed pull requests and local hardware-signed merges (`blacksand merge`).
> This page is retained as historical design context for [0002](../decisions/0002-ci-engine.md)
> and [0004](../decisions/0004-morning-message-and-machine-reports.md).

The signer is the only thing that can move a pin. It's `evaluate.yml`'s commit job as a
script of its own, with only the source of its secrets changed: Parameter Store
parameters its role alone can read, in place of the `evaluator` environment. It runs
no repository code, and it trusts nothing it's given.

A launcher starts it (sets its group to 1) after the independent check
(`evaluate-check`) passes on the default branch with a changed pin (an archive holding
`outputs/pin/pin.json`; a quiet hour's carried `ready/` isn't one). For each proposal
it finds, it checks:

1. the operator's publish switch is literally `true` (`TRUE`, `true ` or a missing
   parameter leave it off, and no credential is asked for);
2. the proposal is for this repository and this branch;
3. `main` is still the exact commit the check saw;
4. the tree it builds, with git plumbing alone (no checkout, hook, filter or attribute),
   changes the pin file alone;
5. the channel is one this signer allows;
6. the pin's release tag exists upstream, names the pinned commit, and is newer than
   `main`'s, or is `main`'s own, with the channel's entry unchanged, while only the
   provider CLIs move (the provider lane: "Pin provider CLIs: name@version, …");
7. the whole pin, against `main`'s, keeps every rule the repository's own pin validation
   has: `ci/signer/check-pin.ts` runs `src/trust/`'s `evaluatorShape` (with
   `validatePin`), the bounds every Mac applies to an evaluator commit, so every field,
   date, device tool and lock hash. It runs from the signer's own program, a verified
   commit's `ci/` and `src/trust/`, with a clean environment, on the two pins as data;
8. for a pin whose `providers` differ from `main`'s (a provider move, alone or beside a
   channel move), every machine its configuration lists has reported a commit that
   understands the `providers` section ([the machines' reports](#the-machines-reports)).
   Any other pin never waits on the reports.

Then it signs with the evaluator's key and pushes. The push is a plain one: if `main`
moved after the check, it isn't a fast-forward, and it fails. It writes the outcome to
`signer/outcomes/`, removes the proposal, and sets its own group to 0, whatever
happened. Every Mac checks the pin again before it installs it.

The credential is the evaluator GitHub App: Contents write on this one
repository, a token minted for each run and revoked after it. `main`'s rules let it push
as a plain fast-forward, with no bypass actors: no force-push and no deletion, for the App
as for everyone. Moving to a host without Apps means replacing `mint_token` and the push
header, nothing else.

Until the negative tests pass on the real signer, the publish switch stays off and a
maintainer signs each pin.

## The machines' reports

Decided in [0004](../decisions/0004-morning-message-and-machine-reports.md). A machine
that runs code from before the provider lane can't read a pin with `providers`, refuses
the evaluator's commit, and stays refused while it's on `main`. So the signer won't move
a provider until every machine that must take it has said it can.

Each listed machine writes the Blacksand commit it runs, the one its updater verified, to
its own key in the CI bucket: `<machines.prefix>/<name>.json`, rewritten whenever it moves
to a new commit:

```json
{"version": 1, "machine": "<name>", "commit": "<the full 40-hex commit>", "at": "<when it wrote this, RFC 3339 UTC>"}
```

Exactly those four fields; `machine` is the key's own name, and `at` an RFC 3339 UTC time
(`2026-11-12T00:00:00Z`, fractions of a second allowed) that is a real date. A report is
at most 4,096 bytes. Before a provider move, the signer fetches `main`'s whole history and
reads every listed machine's report, at most 4,097 bytes of it (a ranged read), so a
large object is never read in full. It holds the move ("refused", with a reason that
starts `held:` and names the machine) when a report is missing, larger than 4,096 bytes,
isn't exactly one such document, names a commit that isn't on `main`,
or names one that doesn't contain `machines.providersSince`, the commit that taught the
verifiers the `providers` section. A configuration with no `machines`, or an empty list,
holds every provider move too. A report can only hold a move back: it can't make the
signer sign anything it wouldn't sign otherwise, and the commit it names is checked
against `main`'s own history, never trusted. A held move holds that proposal alone: the
signer goes on to the next. Whoever can write a machine's key can claim any commit on
`main`; the signer checks the commit's ancestry, not that the machine runs it.

What it doesn't cover: a T3 move whose pin carries an unchanged `providers` isn't held, so
a machine still on old code refuses it, as before. A machine that never reports holds
every provider move until it does, or until the operator takes it off the list.

How each machine writes its report isn't built: no listed machine (the desktop, the SSH
hosts, the phone service hosts) has a way to write to the CI bucket today. Until an operator
builds one, no report exists, and the signer holds every provider move.

## Its configuration

The `config` object in the signer's user data. There are no defaults.

| Field | What it is |
|---|---|
| `region`, `bucket` | The CI bucket |
| `group` | The signer's own Auto Scaling group |
| `proposals` | The prefixes it reads proposals from: `["mac/signer", "cloud/signer"]` |
| `repository` | `{"name", "url", "branch"}`: the repository's short name (as the sites' configurations name it), its HTTPS remote, and `main` |
| `upstream` | The upstream repository whose tags are checked |
| `channels` | The channels it may move: `["nightly"]` |
| `parameters` | Parameter names: `signingKey` (the evaluator's SSH key), `appPrivateKey` and `appClientId` (the evaluator App), `publish` (the switch) |
| `app` | `{"api", "repository"}`: the code host's API and `owner/name`. The App's installation token is for this repository alone, with Contents write, and it's revoked when the check ends |
| `machines` | `{"prefix", "names", "providersSince"}`: the bucket prefix the machines' reports are under (`machines`); the machines that must report before a provider move, at least one, each a lowercase name of letters, digits and hyphens (each SSH host and phone service host, and the desktop); and the full commit on `main` that taught the verifiers the `providers` section (in a repository whose history starts with that section already understood, its first commit). The prefix and the list are one input each in the operator's infrastructure configuration ([the machines' reports](#the-machines-reports)) |
