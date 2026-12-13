# Security policy

## Reporting a vulnerability

Report it privately through GitHub. Open this repository's **Security** tab, then
choose **Report a vulnerability**. Keep vulnerability reports out of public issues, pull
requests, and discussions.

Blacksand has one maintainer. You can expect:

- The maintainer will acknowledge your report within 7 days.
- Once the maintainer reproduces the issue, you'll receive an assessment with a planned fix or
  an explanation.
- The maintainer will publish a GitHub security advisory for each confirmed issue and credit you
  if you ask.
- You and the maintainer will agree on a disclosure date before publication.

There's no bug bounty.

## Scope

Everything in this repository is in scope:

- the `blacksand` CLI, core library, and commit trust checks (`cli/`, `src/`, `.allowed_signers`);
- the agent gateway (`services/gateway/`);
- the Kubernetes sandbox, including its proxy, manifests, node egress floor, and run records
  (`substrates/kubernetes/`);
- blacksand-t3:
  - the strip rules and the files they inject (`tooling/blacksand-t3/lib/rules.mjs`,
    `tooling/blacksand-t3/lib/files/`);
  - the build, verification and install pipeline (`tooling/blacksand-t3/bin/`,
    `tooling/blacksand-t3/lib/`);
  - self-update and the pin trust rules (`tooling/blacksand-t3/lib/selfupdate.mjs`);
  - the setup scripts (`tooling/blacksand-t3/install.sh`, `tooling/blacksand-t3/scripts/`);
- repository rulesets and landing hooks (`.github/rulesets.json`, `.githooks/`, `scripts/`) and
  CI on owned machines (`ci/`), including the job table, launcher, guest startup script, and
  image scripts;
- instructions in a README or `docs/` folder that would weaken a machine's security if
  followed as written.

Examples of what to report:

- a way for a sandboxed agent to reach a host its run didn't allow, or to read a
  credential it wasn't given;
- a way for an agent account, a LAN peer, or a tailnet peer to gain access or deny
  service;
- a way for a commit not signed by a listed key, a compromised upstream release or a
  compromised npm package to get past the checks;
- a call home that survives T3's strip rules and the build's checks.

Out of scope:

- T3 Code itself, when blacksand-t3's changes didn't cause the issue. Report it to
  [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
- Third-party software: agent-sandbox, gVisor, Kubernetes, the agent CLIs, Tailscale,
  macOS, Homebrew, npm packages and the rest. Report it to that project.
- The limits each component documents. For T3, that's the non-goals and accepted limits
  in its [threat model](tooling/blacksand-t3/docs/security/threat-model.md#non-goals), such as
  network enforcement at runtime, root or the admin account on a host, and power loss
  in the documented windows. For the Kubernetes sandbox, it's the list under
  [What it protects against](substrates/kubernetes/README.md#what-it-protects-against)
  that starts "It doesn't protect against".

## What to include

- the commit (`git rev-parse HEAD`), macOS or Linux version, and CPU;
- for T3, the role (`ui`, `host` or `both`) and the setup steps that matter;
- for the Kubernetes sandbox, the k3s or EKS version and the gVisor version;
- the account, network, or key an attacker needs;
- steps to reproduce and what you expected to happen;
- logs with secrets, hostnames, usernames, and home paths removed.

## Checking what you run

Every release is a first-parent commit on `main` (typically a `--no-ff` merge of a signed pull
request) with an SSH signature from a key in `.allowed_signers`. The repository's first commit
is the genesis root. It lists two keys, each with full authority.

- `blacksand-maintainer`, held on the maintainer's hardware security key, which signs
  commits, pins and tags;
- `blacksand-recovery`, on a spare hardware security key kept in a safe, used only to
  replace a lost or compromised maintainer key.

The signer list excludes CI keys. The maintainer signs pins.

The verification site has its own account and login outside GitHub. It publishes the genesis
root's full SHA, both keys and their fingerprints, a known-good checkpoint, and incident notices.
[verify.blacksand.run](https://verify.blacksand.run/)
Before you run anything from a new clone, check it against that page with your system's
`git` and `ssh-keygen`, as [cloning](tooling/blacksand-t3/docs/install/clone.md#put-it-at-the-commit-you-trust)
shows. `ssh-keygen` checks SSH signatures offline. Blacksand uses neither Sigstore nor X.509.
See [keys and incidents](tooling/blacksand-t3/docs/security/keys-and-incidents.md).

## Supported versions

Blacksand supports only `main` and lands fixes there as signed commits. There are no release
branches. Readers can use signed tags to find the launch and each change to `.allowed_signers`.
Machines ignore those tags. Machines running blacksand-t3 follow `main` through
[self-update](tooling/blacksand-t3/docs/updates/self-update.md).

## Security documentation

- [Threat model](docs/security/threat-model.md) for Blacksand
- [Threat model](tooling/blacksand-t3/docs/security/threat-model.md) for blacksand-t3
- [What the Kubernetes sandbox protects against](substrates/kubernetes/README.md#what-it-protects-against)
- [Privacy](tooling/blacksand-t3/docs/security/privacy.md)
- [Supply chain](tooling/blacksand-t3/docs/security/supply-chain.md)
- [Keys and incidents](tooling/blacksand-t3/docs/security/keys-and-incidents.md)
- [Host hardening and the CIS Benchmark](tooling/blacksand-t3/docs/security/hardening-cis.md)
- [Testing](tooling/blacksand-t3/docs/security/testing.md)
