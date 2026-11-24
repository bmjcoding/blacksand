# 0002. Run CI with a launcher we own, on a Mac site and in a cloud account

- **Status:** accepted on 2026-11-10.

## Context

CI ran as five GitHub Actions workflows on GitHub-hosted runners: checks and deep tests, the
pinned-release build, a weekly code scan, the hourly upstream evaluator (evaluate, independent
check, commit, alerts), and a daily trust sweep. Hosted runner minutes are a metered resource,
and a project that depends on one provider's runners can't move its source control without
rebuilding its CI.

The goal is CI that depends on no single source-control provider, runs on machines the operator
controls, and keeps working when one of them is down: a Mac as the primary site, and a cloud
account as a fallback that costs almost nothing while idle. The trusted design already in place
stays: an untrusted evaluator, an independent checker, a fixed-function signer that never runs
repository code, and every Mac re-checking a pin before installing it. Machines take only
commits signed by an owner key, or by the evaluator's key, which may only move the pin forward.

## Decision

**One small launcher we own, on both sites, with no queue.** Nothing in CI must happen exactly
once: a job's result is advice, and the one lasting effect, a pin move, is a fast-forward onto
one exact commit that each Mac re-checks. So two sites may run the same job without harm, and
the engine needs no queue, lock, lease, fence or failover procedure.

- **Jobs live in each repository.** `ci/run`, given a job name, runs that job anywhere: in a
  guest, or by hand. A job table lists each job's trigger (ref patterns and paths, a timer, or by
  hand), platform (`linux-x64`, `linux-arm64`, `macos-arm64`), size, time limit, the jobs it
  needs, the outputs it leaves, and at most one named secret. No engine-specific YAML.
- **The launcher** is the one trusted program, with a budget of 1,500 lines of TypeScript before
  tests; outgrowing it reopens this decision. It fetches each watched repository with a
  read-only key, checks the default branch's tip with Blacksand's commit-trust check, reads the
  job table from that verified commit only, starts guests, and writes records. It runs no
  repository code. Due work is recomputed on every pass from git, the clock and the records it
  already holds. Triggers are `git fetch` and a clock, so it works with any git host, or none.
- **A guest** is a disposable VM that runs one job as an unprivileged user and is deleted. Its
  input is read-only and its output is size-capped. It has no agent, no registration token and
  no way in. On the Mac site it's a Tart VM behind Softnet, which allows only globally routable
  addresses, so the host's local and private networks are out of reach. At most two macOS guests
  run at once, and guest CPU and memory are capped so the host is never starved. In the cloud
  it's one EC2 instance per job, with no inbound rule, a role that reaches only its own input and
  output prefix, and two independent reapers. Images are built from a pinned upstream image at
  least a day old, and nothing a job leaves behind becomes part of one. No cache is shared
  between jobs.
- **A record** is the signed result of one job (commit, tree, job-table digest, image digest,
  platform, exit, times, and digests of the log and outputs). Each site signs with its own key.
  Records are evidence, never authority.
- **Which site runs a job:** while it can start guests, the Mac site's launcher writes a
  heartbeat to the CI bucket naming the platforms it serves. The cloud launcher, a group of 0
  or 1 that a scheduler wakes periodically, runs every due job on a platform the Mac site isn't
  vouching for. If the heartbeat is stale (30 minutes, an input), it runs everything it can. So
  the cloud is all of CI before a Mac site exists, and the fallback after, with no switch to
  flip.
- **The signer** is the only thing that can move a pin: a separate group of 0 or 1, with its own
  role, the only one that can read the evaluator's key and the push credential. It trusts
  nothing it's given. It checks the repository, the branch, that `main` is still the exact
  commit the check saw, that the tree changes `pin.json` alone, the channel, that the release tag
  is real and newer, and that the operator's publish switch is on. Then it signs, pushes
  fast-forward only, and switches itself off.
- **The push credential** is a GitHub App scoped to Contents write on one repository, with a
  token minted for each run and revoked after it. A write deploy key would carry a repository
  admin's power and never expire. Moving to a host without Apps means replacing this one adapter.
- **Jobs across sites:** a job and the jobs it needs must run on platforms one site serves; each
  site reads only its own records. Jobs that depend on one another move between platforms
  together.
- **The advisory API** is called with no token, keeping the evaluator's guests free of secrets.
  A run that hits the unauthenticated rate limit fails closed and is tried again; no pin moves on
  a partial list.
- **Records expire** after a number of days the operator sets, at each site's local copy as well
  as in the bucket, and never sooner than the longest timer, so no timed job runs early.
- **Cloud guests and zones:** each platform and size has one guest launch template per zone, and
  the cloud launcher tries them in order. It moves to the next zone only when EC2 refuses for
  lack of capacity; after a timeout or any other error it tries no other zone, since a client
  token doesn't stop a second launch in another zone.
- **The code scan** keeps its one upload token, and runs only while its licence allows automated
  analysis of the codebase.
- **Where things live:** the job commands, job table, launcher and image scripts are in each
  repository. The Terraform and each site's configuration belong to the operator, outside it.

```text
 OPERATOR   owner key; cloud sign-in with MFA; confirms each Terraform apply; turns on the publish switch
   |
+=== TRUST BOUNDARY: the Mac site ====================+     +=== TRUST BOUNDARY: the cloud account ==================+
| launcher (trusted, runs no repository code)          |     | CI bucket: records, logs, heartbeat, requests           |
|   fetch (read-only key) -> trust check -> job table  |---->| cloud launcher, group 0..1, woken by a scheduler        |
|   heartbeat: platforms it serves                     |     |   runs what the Mac site isn't vouching for             |
| +== guest boundary: Tart VM + Softnet =============+ |     | +== guest boundary: one EC2 instance per job =========+ |
| | one job, read-only input, capped output, no key  | |     | | own prefix only, no inbound, two reapers           | |
| +==================================================+ |     | +====================================================+ |
+------------------------------------------------------+     | +== signer boundary: group 0..1, own role ===========+ |
                                                             | | only reader of the evaluator key and push credential| |
     git hosts (any) <--- fetch only, read-only keys         | | checks the proposal itself; pin-only fast-forward  | |
     git host <--- the signer's push, pin moves only ------- | +====================================================+ |
                                                             +=========================================================+
     Every Mac re-checks a pin before installing it. Outside alerts: one `ci` check on a hosted monitor.
```

### Alternatives considered

- **Self-hosted GitHub Actions runners, or tools built on them:** they keep Actions as the
  control plane.
- **A hosted engine (Buildkite):** it moves the control plane to a vendor.
- **A packaged CI server (Woodpecker, Forgejo Actions):** a server, a database and forge
  integration, with a way in from outside.
- **Kubernetes engines (Tekton, Argo):** controllers to run, a monthly cluster floor in the
  cloud, and a pod is not a VM.
- **A workflow engine such as Temporal:** its server must be restored before work moves when the
  primary site fails.
- **An engine on the Mac with a local queue, and a cold cloud controller started by hand:** CI
  then stops on a Mac failure until someone acts.
- **A claim service in the cloud that scales to zero:** close in cost and recovery, but it named
  no host-network control for guests on the Mac.
- **A lock between the sites, or a manual switch for the fallback:** a second CI run does no
  harm, so neither earns its parts.
- **Webhooks:** they need a way in or a relay, and polling is needed behind them anyway.
- **The signer on the Mac, or the evaluator's key in KMS:** the first shares a host with hostile
  guests; the second needs signing code of our own.
- **A Mac in the cloud:** a 24-hour minimum bill. macOS jobs wait for an owned Mac.
- **Crabbox, as an engine, a guest loop or a hand tool:** it removes none of the trusted
  admission, isolation, cleanup or checking this design needs. Its own security policy treats
  repository configuration as executable automation and puts hostile repositories out of scope,
  and its audit features depend on its coordinator. A clean-machine run is what a guest and a
  signed record give.

## Consequences

- **Security:** hostile code runs only in disposable guests that hold no key and can't reach the
  host's local or private networks or other jobs' outputs. The launcher reads job tables only
  from commits signed by an owner key, so a branch or pull request can't choose what runs, on
  what, with which secret. The evaluator's key lives only behind the signer's role, and the
  signer re-checks every proposal; each Mac re-checks every pin. Not protected against: a
  hypervisor or Softnet escape on the Mac site, which may share the machine with other services;
  hostile jobs' open egress to the internet; a stolen Mac site CI certificate holding the cloud
  off the Mac site's platforms until it's revoked; a hijacked Terraform apply, which can read the
  signer's parameters.
- **Failure and recovery:** an evaluation can fail on GitHub's rate limit, most likely when
  guests share one public address; then no pin moves until a later run succeeds. CI holds no
  state it can't recompute, so there's nothing to restore. A lost record means the job runs
  again. When the Mac site is lost, Linux CI resumes unattended in about an hour (the stale
  window, one wake and two boots); macOS jobs wait for an owned Mac. When the cloud is lost, the
  Mac site's platforms carry on; x64 jobs and the signer wait.
- **Cost:** while idle, the cloud side costs a few dollars a month (the launcher's short wakes,
  image snapshots, records and logs). Before a Mac site exists, the cloud carries the whole Linux
  load. AWS has no hard spending cap; budgets only alert.
- **What an operator runs:** rebuilding the images monthly; a periodic takeover test that stops
  the Mac site's launcher and watches the cloud take over; a yearly CI certificate renewal;
  watching the `ci` check and the budget alerts. Nothing in CI needs an immediate response:
  every result is advice.
- **Lock-in:** a job is `ci/run`, and a git host is a remote URL and a fetch key. Moving means
  replacing four parts: the VM tool, the cloud calls, the bucket and the timer. The code scan
  stays tied to its host by its licence, not by the engine.

## Revisit when

- The launcher outgrows its 1,500-line budget.
- The Mac site's guest slots can't hold the load, or the cloud share stays high after the Mac
  site is primary.
- A job needs exactly-once behaviour, or something other than a pin move becomes a lasting
  effect of CI.
- Softnet or Tart changes its licence, its isolation, or its supported macOS versions.
- macOS CI is needed while the Mac site is down.
