# Contributing

Issues and pull requests are welcome. Follow the private reporting process in
[SECURITY.md](SECURITY.md) for vulnerabilities.

## The repository

| Path | What it is |
|---|---|
| `src/`, `blacksand` | The `blacksand` command and its commit trust checks (`src/trust/`) |
| `substrates/kubernetes/` | The Kubernetes sandbox: runner, proxy, manifests and the EKS Terraform modules |
| `services/gateway/` | The gateway: the MCP and model proxy agents call, with its policy, Kill Switch and audit |
| `tooling/blacksand-t3/` | blacksand-t3: builds T3 Code from upstream source with its calls home removed |
| `ci/` | Owned CI: the job table, the launcher, guests, images, the signer and the update pipeline |
| `scripts/` | The test runner, the property-test replayer and the single-executable build |
| `docs/` | Architecture decisions, CI guides and the threat model |

## Set up

You need Node.js 24 or later, git, and [ShellCheck](https://www.shellcheck.net/) for shell
scripts. Run these commands once per clone:

```sh
npm ci                                # TypeScript, fast-check and esbuild, pinned, no install scripts
git config core.hooksPath .githooks   # the pre-push hook below
```

## Build, lint and test

```sh
npm run typecheck    # tsc --noEmit, for src/, scripts/, ci/ and services/, then tooling/blacksand-t3's TypeScript tests
npm test             # the fast tier: a few seconds
npm run test:deep    # signed histories, installer runs, real timeouts, property sweeps
shellcheck -S warning path/to/script.sh
```

The pre-push hook runs the type check and the fast tests. It runs ShellCheck on the shell
scripts changed by the push. CI runs both test tiers.

A test file named `*.deep.test.*` is in the deep tier. Every other `*.test.*` file is in the
fast tier. [scripts/test.ts](scripts/test.ts) says what belongs where. Property tests use
fast-check, in `fuzz-*.ts` and `*-property.test.ts` files. They run a fixed seed in the fast
tier and a fresh one in the deep tier. A failure prints the seed and the command that replays
it ([scripts/fuzz.ts](scripts/fuzz.ts)).

To build the single executable for this machine, run `node scripts/build-sea.ts --node PATH`.
Pass the official Node build from nodejs.org as PATH. The script checks it against the pinned
SHA-256 hash before writing `dist/blacksand`.

Changes under `tooling/blacksand-t3/bin/`, `tooling/blacksand-t3/lib/` or
`tooling/blacksand-t3/test/stripped/` also need a full build: run
`BLACKSAND_T3_UNISOLATED_BUILD=1 blacksand t3 check --build` in a checkout that isn't an
install, or let the `build.yml` workflow run. [Testing](tooling/blacksand-t3/docs/security/testing.md)
describes the suite. Changes to the Kubernetes sandbox also need its deep tests on a real
cluster: `substrates/kubernetes/test/journey.deep.test.ts` lists the environment it needs.

## Commits and sign-off

- One change per pull request, with the test that would fail without it.
- Describe what the commit changes.
- Sign off every commit (`git commit -s`). The `Signed-off-by` line certifies the
  [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the
  change, or otherwise have the right to submit it under the project's MIT license. CI's `dco`
  check fails a pull request with a commit, merge commits included, whose trailers (the
  message's last paragraph, as `git interpret-trailers` reads it) have no `Signed-off-by`
  carrying its author's email. To add one to commits you've made, run
  `git rebase --signoff origin/main` and force-push your branch.
- State what each control does and where its protection ends.
- Never commit personal data, real hostnames, account IDs, tokens, or keys. Use the placeholders
  the docs use, such as `t3b-host`, `agent-claude`, `<owner>`, `example.com` and
  `123456789012`. Reproductions use fictional hosts, accounts and service names.

## How a change reaches `main`

A machine running blacksand-t3 fast-forwards to `main` only when every new commit carries an
SSH signature from a key in `.allowed_signers`, including commits on side branches.
[Self-update](tooling/blacksand-t3/docs/updates/self-update.md) describes the checks.

- **Open pull requests from a fork.** The repository has one branch, `main`, and contributors
  can't push branches or tags to it. Signing is optional for contributors.
- **Pull requests aren't merged as they are.** A contributor's commits aren't signed by a listed
  key, and every machine would refuse history that contains them. The maintainer lands an
  accepted change from their own clone with `git cherry-pick -S` (or `git am -S`), which
  re-signs each commit with a listed key and keeps you as its Git author, and your
  `Signed-off-by` line in its message. Before that, from a trusted checkout, they run
  `node scripts/check-dco.ts <base> <your head commit>` on the exact head commit CI tested,
  which also covers a pull request that changed the workflow (with `--repo <clone>` when the
  pull request's objects are in another clone). They land against the exact base and head
  CI tested, both recorded as SHAs, never a branch that can move. Before pushing, they check
  that the landed change is that tested one:
  - a branch on the current `main` is compared tree for tree,
    `git diff --exit-code <your head commit> HEAD`;
  - a branch with merge commits (whose conflict resolutions `git range-diff` doesn't show) is
    compared against the integration tree CI tested: the pull request's merge commit
    (`refs/pull/<n>/merge` at the tested SHA), with `git diff --exit-code <that commit> HEAD`;
  - if `main` moved since the test, they land on the new `main`, run the test tiers again on
    the result, and only then push.

  Then they close the pull request with the SHA of the landed commit.
- **GitHub's merge and squash buttons aren't used for `main`.** GitHub signs those commits with
  its own OpenPGP key, and self-update refuses OpenPGP signatures.
- **`main` is never force-pushed or deleted.** Repository rules refuse both, and a tag can't be
  moved or deleted once it's pushed.
- **Check every push to `main`.** The maintainer runs `scripts/push-main.ts` from a checkout of the
  last verified commit. The script checks the signatures from the genesis root, that the working
  tree matches the commit, that the pin is valid, that the push is a fast-forward, and that the
  pin's tags are upstream. It pushes the checked commit by ID to one named destination.
  CI checks `main` again after every push
  ([keys and incidents](tooling/blacksand-t3/docs/security/keys-and-incidents.md#before-every-push-to-main)).

## Changes that need extra evidence

These files control what each machine trusts, what a build may contact, or what a sandbox may
do. Explain any change in the pull request. The maintainer reviews the evidence before landing
the change.

| File | What it controls |
|---|---|
| `.allowed_signers` | who may sign commits machines take: the maintainer key and the recovery key |
| `src/trust/`, `scripts/verify-history.ts`, `scripts/push-main.ts` | how a machine, and the check before every push, verify those signatures |
| `package.json`, `package-lock.json`, `.npmrc` | the dev dependencies (TypeScript, Node's types, fast-check and esbuild), pinned with integrity hashes |
| `substrates/kubernetes/sandbox/proxy.ts` | what a sandbox may reach, and which model requests it may send |
| `substrates/kubernetes/src/node.ts` | the node egress floor |
| `substrates/kubernetes/src/manifests.ts` | the sandbox Pod's lockdown |
| `substrates/kubernetes/images/agent-tools.sh` | the pinned agent binaries |
| `tooling/blacksand-t3/lib/rules.mjs`, `tooling/blacksand-t3/lib/features.mjs` | what is stripped and replaced, and which rules may be left out |
| `tooling/blacksand-t3/lib/known-hosts.txt` | hosts upstream's source may name without failing the update |
| `tooling/blacksand-t3/lib/native-assets.json`, `tooling/blacksand-t3/lib/known-device-tools.txt` | prebuilt files and device tool versions the app may install |
| `tooling/blacksand-t3/lib/overrides.json`, `tooling/blacksand-t3/lib/known-resolutions.txt` | security overrides, and non-registry dependency sources |
| `tooling/blacksand-t3/lib/pnpm.mjs` | the pinned pnpm and its digests |
| `ci/jobs.json`, `ci/launcher/` | which jobs run, where, for how long and with which secret, and the program that starts them |
| `ci/signer/sign.sh`, `ci/guest/start.sh`, `ci/cloud/boot.sh`, `ci/images/` | the only thing that moves a pin, what a guest and a CI machine run as root, and what the images hold |

For a T3 rule change, include the output of `blacksand t3 check` against the pinned release,
and say which upstream commit moved the code. For a new dependency, say what it's for and why
nothing already in the tree does it.

## Reporting security issues

Use **Report a vulnerability** in the repository's **Security** tab. Include the details listed
in [SECURITY.md](SECURITY.md).
