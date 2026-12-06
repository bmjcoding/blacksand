# Documentation

Start with the README next to the component's code. It links to the component's guides.

## Security

- The [threat model](security/threat-model.md) describes what Blacksand protects, who can
  threaten it, and where its protections end.

## Tools

- [blacksand-t3](../tooling/blacksand-t3/README.md) builds T3 Code from upstream source and
  removes telemetry and other calls home. Its guides are in
  [`tooling/blacksand-t3/docs/`](../tooling/blacksand-t3/docs/README.md).

## CI

- [CI on owned machines](ci/README.md) explains how to set up a deployment and covers the
  job table, launcher, guests, and signer. The design is recorded in
  [decision 0002](decisions/0002-ci-engine.md).
  The [decision records](decisions/README.md) list every architecture decision.
- [The update pipeline](ci/update-pipeline.md) covers the nightly evaluation, the hourly watch,
  its morning message, and `blacksand updates`.
  [Decision 0003](decisions/0003-update-pipeline.md) covers the pipeline.
  [Decision 0004](decisions/0004-morning-message-and-machine-reports.md) covers the message sender
  and machine reports.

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
