# Supply chain

> **Applies to:** this repository, its CI, and every machine's updates, macOS and Linux.

What runs on a machine comes from four places: this repository, upstream T3 Code, the
npm registry, and the tools that build them. Each has its own control, and each
machine re-checks what CI proposes.

## This repository: signed commits

- **Machines take only signed history.** Self-update fast-forwards to `main` only
  when every new commit, side branches included, has exactly one SSH signature from a
  principal in `.allowed_signers`. Self-update reads that list from each commit's
  first parent, so a commit can't add the key that signs it. It refuses OpenPGP and
  X.509 signatures, unsigned commits, and commits with no parent
  ([self-update](../updates/self-update.md)).
- **Two principals.** The owner's SSH key may sign anything. The evaluator's key
  (`blacksand-evaluator`) may sign only single-parent commits that change `pin.json`
  alone and move a channel forward to a real upstream release.
- **A fresh clone gets the same rule.** The same code verifies it from its first
  commit forward, and refuses a shallow clone.
- **GitHub's role is transport.** Someone who gets into the GitHub account can push,
  but machines refuse what the allowed keys didn't sign. The `main` ruleset blocks
  force-push and deletion, with no bypass actors. Secret scanning and push protection
  are on.

## Upstream releases: the evaluator, re-checked locally

- CI's `evaluate` job builds candidates with a read-only token and no secrets. Its
  output is only a proposal.
- The secret-free `check` job re-derives the gates on a fresh runner that runs no
  upstream or npm code. A separate credential job executes only inline workflow
  shell and pinned GitHub-owned actions ([evaluator](../updates/evaluator.md)).
- **Each machine is the authority.** It re-derives the gates from upstream's git, npm,
  the advisory sources and this repository, then strips, typechecks, scans and
  smoke-tests the release itself. At worst, a forged CI result or a stolen evaluator
  key can hold an update, make it fail, or pin a real newer release that passes the
  machine's own gates.
- Strict strip rules stop a release when their required anchors drift. The host
  scan stops unlisted, non-reserved hosts found in URL literals in the scanned app
  source. Neither audits arbitrary new code or proves that a release has no new
  outbound behaviour ([limits](../building/pipeline.md#limits)).

## npm dependencies

- **A 24-hour minimum age.** Every dependency version a release adds must be at least 24
  hours old, and so must every provider CLI version (the provider lane): one rule for
  waiting, for every upstream. The gate holds only new third-party packages, which is where a hijacked
  release does its damage. It doesn't hold upstream's own code.
- **The security fast lane.** It waives the wait in two cases: a fix to an advisory
  open against the pinned release, or a same-major Electron that takes a Node.js
  security release or a new Chromium. Either must come from the usual publisher. A
  publisher change never gets the fast lane ([fast lane](../updates/fast-lane.md)).
- **A dependency's identity includes its bytes.** The identity is the name, version,
  source and integrity. The gates refuse a changed tarball for an existing version,
  and a non-registry source needs an owner-signed entry
  ([dependencies](../building/dependencies.md)).
- **Install scripts run for five packages only.** These are the ones the desktop build
  needs. The build guards the packager's own production install and verifies it file
  by file.
- **Device tools install from frozen, reviewed lockfiles.** Their install scripts
  don't run. Native files come from an owner-signed list of archives checked by
  SHA-256 ([device tools](../building/device-tools.md)).
- **Builds run as an unprivileged account.** That account can't read your home, and
  only root can change its tools ([build account](../building/build-account.md)).

## Build tools

| Tool | How it's trusted |
|---|---|
| pnpm | pinned version; registry tarballs pinned by SHA-512; the binary checked by SHA-256 before every run; never Corepack or `PATH` ([pnpm pin](../updates/pnpm-pin.md)) |
| Rust on Linux | rustup-init 1.29.2 pinned by SHA-256; toolchain 1.99.1 |
| git | 2.55.0 or later, checked before every call; run with the machine's git configuration ignored, HTTPS only |
| Node on Linux | v26.15.0 from nodejs.org, checked against a SHA-256 pinned in `install.sh` (the same release and digests as `ci/images/linux.sh`). The pin was taken from nodejs.org's `SHASUMS256.txt` after checking its signature with `gpgv`; the installer checks the digest, not the signature |
| Homebrew packages (macOS: git, Node, Rust, the 1Password CLI) | Homebrew's own trust; not pinned or age-gated |
| Electron and native prebuilt binaries | versions pinned by upstream's lockfile; not built here |
| actionlint (CI) | a release download checked against a pinned SHA-256 |

## GitHub Actions

- **Only GitHub-owned actions, pinned to full commit SHAs.** The repository allows
  GitHub-owned actions only, and GitHub enforces SHA pinning. `ci.yml` parses every
  workflow as YAML and checks every `uses:`. A `uses:` the check can't read fails it.
- **Why third-party actions are refused.** An action runs with the job's token, and in
  the `commit` job it runs next to the signing key. Someone can move a tag to new
  code, and a third-party publisher can be compromised. With GitHub-owned actions
  pinned by SHA, there is one publisher and the code can't change.
- **Least privilege.** The default workflow token is read-only, and workflows can't
  approve pull requests. `evaluate.yml` starts from `permissions: {}`, and each job
  asks only for what it needs
  ([evaluator](../updates/evaluator.md#the-four-jobs-evaluateyml-hourly)).
  `actions/checkout` runs with `persist-credentials: false`. Publication requires
  explicit repository opt-in and owner provisioning. Only the `commit` job names
  the main-only `evaluator` environment. Its signing key goes to a mode-600 file
  deleted after signing; the App token is scoped to this repository's Contents
  write permission. No repository script shares that runner with either key.
- **Anyone who can change a workflow on main can read its environment keys.** For that reason,
  agent accounts hold no token with `workflow` scope
  ([keys and incidents](keys-and-incidents.md)).

## Advisories and alerts

The alert job checks everything a build of the pinned release installs: the resolved
lockfile, each device tool's frozen closure, and the staged production install. It
reads OSV, GitHub's Advisory Database and the device tools' own repositories, and
fails closed on a partial answer. High, critical, unrated and malicious-package
advisories open an issue per package, and GitHub sends each issue by email and push
notification. The job lists moderate and low advisories in one rolling issue that
never notifies ([alerts](../updates/evaluator.md#alerts)).

## Not done yet

- No SBOM is published. The inventory is `pin.json` (the release and device tool
  lockfiles), upstream's lockfile at the pinned commit, and the alert job's stage
  records.
- The fast lane reads npm provenance but never verifies it. Provenance can take a
  version out of the fast lane, never put one in.
- The `evaluator` environment has no required reviewers. Its branch policy must
  admit only `main`, and publisher provisioning must preserve the main writer,
  signature and history protections. Contents write is not a pin-only permission:
  an App can change scripts that the secret-free jobs run. The credential job's
  data-only handoff and inline implementation protect its keys from those scripts;
  installed machines still verify history and gates independently
  ([keys and incidents](keys-and-incidents.md#the-evaluator-app-key-leaked)).

The residual risks are listed in the [threat model](threat-model.md#residual-risks).
