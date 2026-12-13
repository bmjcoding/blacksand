<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/blacksand-lockup-on-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/blacksand-lockup-on-light.svg">
    <img src="docs/assets/blacksand-lockup-on-light.svg" alt="Blacksand" width="300">
  </picture>
</p>

<h3 align="center">The secure ground your AI agents run on.</h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/badge-alpha-dark.svg">
    <img src="docs/assets/badge-alpha-light.svg" alt="Alpha" height="20" align="absmiddle">
  </picture>
  &nbsp;&nbsp;
  <a href="#quick-start">Quick start</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="docs/security/threat-model.md">Threat model</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="docs/README.md">Docs</a>
</p>

Blacksand limits what an agent can reach and keeps your credentials outside its sandbox.
It works with Claude Code, Codex, or your own agents.

## How it works

- **A fresh sandbox for every run.** Blacksand creates an isolated sandbox with an empty
  workspace and supplies only the files you give it. It removes the sandbox when the run ends.
- **Network access through a proxy.** The proxy is the sandbox's only route out. It reaches only
  the hosts you allow for that run and logs every request, including the ones it refuses.
- **Credentials stay outside.** The proxy adds your key to each model request it allows,
  limits which models the agent may call, and caps how many requests it makes. The agent
  holds only a token for its own proxy, which expires with the run.
- **A record of every run.** Blacksand records what ran, where it ran, which policy applied, and
  what changed. It records failed and canceled runs too.
- **Signed commits.** Machines update only to commits signed by a key the repository lists,
  checked locally, so access to the GitHub account alone can't change them. The first commit
  and its keys are available outside GitHub at [verify.blacksand.run](https://verify.blacksand.run/).
  Use them to check a new clone before running its code.

## Install

You need Node.js 24 or later and git. Run Blacksand as your own user. It refuses to run as root.

Use the block in the [cloning guide](tooling/blacksand-t3/docs/install/clone.md#put-it-at-the-commit-you-trust).
It fetches the repository without checking out files. It uses your system's `git` and
`ssh-keygen` to check the first commit, keys, and checkpoint against
[verify.blacksand.run](https://verify.blacksand.run/), then checks out that checkpoint.
Run the following after the checkout:

```sh
cd blacksand
./blacksand verify
```

`verify` checks that a listed key signed the first commit and every later first-parent commit on
`main`, and that the files on disk match `HEAD`. It prints the first commit and the keys'
fingerprints so you can compare them with the verification page. Blacksand doesn't apply
configuration yet, so `verify` ends with `not verified` (exit 4).

## Quick start

Blacksand supports pluggable sandbox environments. The first is Kubernetes on a single k3s
node. Prepare the node with the [setup guide](substrates/kubernetes/README.md#setup), then run:

```sh
./blacksand k8s setup
./blacksand k8s run --repo ~/code/project --prompt-file task.md \
  --agent claude \
  --route anthropic=https://api.anthropic.com@anthropic-key \
  --tools-image blacksand.local/agent-tools@sha256:… \
  --out runs/first-task
```

When the run ends, you get a patch with the agent's changes and the run record.

<sub>MIT licensed. To report a vulnerability, see [SECURITY.md](SECURITY.md).</sub>
