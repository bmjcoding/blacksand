# Documentation

Start with the README next to the component's code. It links to the component's guides.

## Security

- The [threat model](security/threat-model.md) describes what Blacksand protects, who can
  threaten it, and where its protections end.

## CLI

- [Blacksand CLI](../cli/README.md) documents the `blacksand` / `bs` commands (`status`, `plan`,
  `verify`, `t3`, `merge`, `push`, `k8s`) and global shell shims.

## Tools

- [blacksand-t3](../tooling/blacksand-t3/README.md) builds T3 Code from upstream source and
  removes telemetry and other calls home. Its guides are in
  [`tooling/blacksand-t3/docs/`](../tooling/blacksand-t3/docs/README.md).

## Decisions & CI

- The [decision records](decisions/README.md) list every architecture decision, including
  [decision 0005](decisions/0005-signed-pr-adoption.md) (signed pull requests, hardware-signed
  merges to `main`, and retiring the automated update signer).
- [CI on owned machines](ci/README.md) explains the owned CI launcher, job table, guests, and
  images ([decision 0002](decisions/0002-ci-engine.md)).
- *Historical (superseded by [0005](decisions/0005-signed-pr-adoption.md)):*
  [the update pipeline](ci/update-pipeline.md) ([0003](decisions/0003-update-pipeline.md),
  [0004](decisions/0004-morning-message-and-machine-reports.md)) and [the signer](ci/signer.md).

## Environments

- The [Kubernetes sandbox](../substrates/kubernetes/README.md) runs one task for a coding agent.
  Blacksand removes the sandbox when the task ends.

## Services

- The [gateway](../services/gateway/README.md) stands between agents and the tools and models
  they use. It holds the model provider key, enforces the caller's tool policy, and has a
  Kill Switch and an audit.

## The repository

- [SECURITY.md](../SECURITY.md) says how to report a vulnerability.
- [CONTRIBUTING.md](../CONTRIBUTING.md) says how to propose a change.
