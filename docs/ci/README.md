# CI on owned machines

> **Applies to:** `ci/` (the job commands, the job table, the launcher, the guests'
> start-up script, and the image scripts). The original engine design is
> [0002](../decisions/0002-ci-engine.md).
>
> **Note ([decision 0005](../decisions/0005-signed-pr-adoption.md)):** GitHub Actions
> workflows, the automated pin signer (`ci/signer/sign.sh`), and the `report` / `evaluate` /
> `evaluate-check` update pipeline have been retired. `ci/jobs.json` currently defines
> `checks`, `deep`, and `build` for `linux-x64`; references below to Actions workflows,
> `ci/signer/`, and the update pipeline are historical context from decision 0002.

Every CI result is advice. Each Mac checks and builds a pin itself before it installs it.
The one lasting effect of CI, a pin move, is a fast-forward onto one exact commit. So
two sites may run the same job without harm, and there's no queue, lock or failover
procedure.

## The parts

- **`ci/run JOB`** runs one job anywhere: in a guest, or by hand in a clone. Each job
  calls the commands its GitHub Actions workflow ran.
- **`ci/jobs.json`**, the job table, says each job's trigger (ref patterns and paths, a
  timer, or neither, for by hand only), platform (`linux-x64`, `linux-arm64`,
  `macos-arm64`), size, time limit, the jobs it needs, the outputs it must leave, and
  at most one named secret. A job that names itself in `needs` gets its own last outputs
  (the evaluator's stage records) and doesn't wait for them.
- **The launcher**, `ci/launcher/`, is the one trusted program, within 1,500 lines of
  TypeScript (a test counts them). It shells out to `git`, `ssh-keygen`, `tart` and the
  AWS CLI, and adds no library. It runs no repository code.
- **A guest** is a disposable VM that runs one job as the unprivileged user `ci-job`, then
  is deleted. It holds no key. `ci/guest/start.sh` is its start-up script.
- **A record** is the signed result of one job: commit, tree, the job table's digest,
  the image, the platform, the outcome and exit, times, and digests of the log and
  outputs. Each site signs its own (`ssh-keygen -Y sign`, namespace
  `blacksand-ci-record`). Records are evidence, never authority.
- **The signer**, `ci/signer/sign.sh`, is the only thing that can move a pin
  ([the signer](signer.md)).

| Today's workflow | Its job |
|---|---|
| `ci.yml` | `checks`, `deep`: push jobs on `main` and pull-request heads |
| `build.yml` | `build`: a push job with the same path filter. It works out the channels itself |
| `evaluate.yml` alerts | `report`: hourly, the watch, with the pipeline's one secret `pipeline` ([the update pipeline](update-pipeline.md)) |
| `evaluate.yml` evaluate | `evaluate`: after `report` each hour, a full run only when the pipeline decides, and on a push that changes an approval file or a rule. Hostile by design. Its outputs are a proposal |
| `evaluate.yml` check | `evaluate-check`: needs `evaluate`, runs in a fresh guest with no secret, and writes the held list |
| `evaluate.yml` commit | not a job: the signer |
| `trust-nightly.yml` | `trust-sweep`: timed, daily |
| `codeql.yml` | `codeql`: timed, weekly, and only while `CI_CODEQL_LICENSED=true` in the site's configuration |

The update pipeline ([0003](../decisions/0003-update-pipeline.md), [its page](update-pipeline.md)) sets the
evaluation's timers. A need may name another job's last outputs as `<job>@last`: it never waits, and the guest gets
that job's latest outputs at this site, as `CI_NEEDS/<job>@last`.

## How work is found

Each pass (every minute), the launcher fetches each watched repository into a bare
mirror with a read-only key. It checks the default branch's tip with Blacksand's
commit-trust check (`src/trust/`), from a first commit an owner key in the site's
configuration signed. It reads the job table from that verified commit only, so a branch
or pull request can't change which jobs run, on what, or with which secret. If the tip
doesn't pass, the last verified table stays, and no job gets a secret. If a verified
commit's table can't be used (malformed, say), the last one that could stays, kept in
the mirror so a restart keeps it too. Then, from git, the clock and its records:

- a push job is due for each watched tip with no record for it (with paths, only when
  one of them changed since the last recorded commit, or since a branch left `main`);
- a timed job is due for its latest scheduled time with no record: missed times collapse
  into one run, and only one timed run of a job goes at a time;
- a job is due by hand when an operator writes `requests/<name>.json`
  (`{"repository": "...", "job": "...", "ref": "refs/heads/..."}`) to the bucket;
- a job that needs another runs, under the same key, once that one's record exists, on
  the commit that one ran, with its outputs; but one with a secret on the default branch
  (`report`) runs the verified tip as it is then, still with the outputs of the run it
  needs, since that tip is the only commit its secret goes to. Every prerequisite record
  the site still keeps (`keepDays`) counts, however old, so after an outage the jobs that
  need it still run.

A job's secret goes only to a run of the default branch's verified tip, in a repository
whose history is signed. A record is signed in the run's own folder and moved into
place (outputs, then signature, then record) only once signed, so nothing is kept or
sent without its signed record; a run whose signing fails leaves nothing behind. A launcher killed
mid-job wrote no record, so that job is due again. At start-up a launcher deletes the
guests the old one left, their inputs and its abandoned run folders, and any record
without its signature or outputs without a record. A guest that can't be accounted for
(a failed listing, or a deletion or termination that failed, whether when its run ended or
when it was reaped) holds every new start, and the heartbeat, off until it's gone; each
reap tries again.

## Which site runs a job

Every `heartbeatMinutes`, after a reap that accounted for every guest, the Mac site's launcher
writes `mac/heartbeat.json`, naming the platforms it has evidence it can start a guest of
now (none: no heartbeat): one of its guests has been running at least 20 seconds, or a
probe guest starts with Softnet and is still running when its own 20-second deadline
stops it. A probe is a guest like a job's: it takes a free slot and that slot's CPU and
memory (no free slot, no probe), it's named with a deadline so a reaper deletes it if its
launcher dies, and it has no input, so it stays up until stopped. A probe that exits or
dies early is no evidence: a locked keychain or a missing Softnet fails it at once. No guest starts, and no heartbeat is written, below the disk
floor, after three failed starts in a row, or when a base image isn't its configured
digest. The cloud launcher runs only jobs on platforms no fresh heartbeat vouches for,
and a heartbeat vouches for no more than `vouchedPlatforms` (the platforms the Mac site can
serve), so a stolen Mac site certificate holds off the Mac site's platforms at most. A heartbeat is stale after `staleMinutes` (30), so the cloud is all of CI
before the Mac site, and the fallback after, with no switch to flip. Each site keeps its own
records, under its own prefix, so a job and the jobs it needs must run on platforms one
site serves. They move between platforms together: today `evaluate`,
`evaluate-check` and `report` are one group, all on `linux-x64`. A test holds
`ci/jobs.json` to it (`ci/launcher/table.test.ts`).

## How long records last

Records, outputs and logs expire after `keepDays`, an input in each site's
configuration. Each pass, a site deletes its own copies older than that, on disk and in
memory, before the bucket's lifecycle does (the bucket counts from the upload, which comes
after the run), so the Mac site never uploads an expired one again. A forgotten record only means
the job is due again. The window can't be shorter than a timer's longest wait plus its run:
a site whose `keepDays` is shorter runs none of that repository's jobs, and says so. Today
the weekly code scan needs 7 days and an hour, so at least 8 days. The lasting evidence is
git history and the signer's outcomes.

## Guests

- **On the Mac site:** a Tart clone of the base image, headless, behind Softnet (globally
  routable addresses only). Left to its defaults, Softnet also lets a guest reach the host's
  own address on the vmnet bridge, so every guest, a job's or a probe's, runs with
  `--net-softnet-block=@host`, and only DNS (port 53, TCP and UDP) to the resolver vmnet
  runs there is allowed back; DHCP is answered before those rules. The input is shared read-only and the output on a disk
  file of a fixed size. It's killed at its deadline and deleted. Slots cap CPU and
  memory; at most two macOS guests run at once. A guest's name carries its deadline.
- **In the cloud:** one instance per job from a guest launch template, tagged with its
  deadline and its site. Its role reaches only its own prefix. The guest's root timer
  powers it off at the deadline, the launch template terminates it on shutdown, and the
  launcher terminates any guest past its deadline tag. Only root in the guest may reach
  the metadata service.

Images: `ci/images/linux.sh` (the Mac site's Linux base, and the cloud images) and
`ci/images/macos.sh` (the Mac site's macOS base), each from an upstream image pinned by digest
and at least 24 hours old. Nothing a job leaves behind becomes part of an image.

## The cloud launcher and the signer

Both are machines in Auto Scaling groups of 0 or 1, built from the cloud image. At boot,
`ci/cloud/boot.sh` reads the launch template's user data:

```json
{"role": "launcher", "bucket": "<bucket>", "region": "<region>", "deadlineSeconds": 45000,
 "program": {"key": "bootstrap/<name>.tar.gz", "sha256": "<hex>"},
 "config": { "...": "the site configuration, or the signer's" }}
```

It fetches the program from the bucket, refuses it unless its SHA-256 is the one the
launch template names, and runs it as the user `ci` under root's watchdog: at
`deadlineSeconds` it's sent TERM (the signer revokes its token on TERM), and KILL 30 seconds
later. When it ends, however it ends, the script sets its own group to 0. The signer's
deadline is 600 seconds, as the workflow's commit job had; the launcher's is `maxHours`
and half an hour. The program is `git archive --format=tar.gz <commit> ci src/trust package.json`
of a commit `blacksand verify` passes.

## What it doesn't protect against

As the decision's Consequences say: a hypervisor or Softnet escape on the Mac site, which
may share the machine with other services; hostile jobs' open egress to the internet; a
stolen Mac site CI certificate, which can write a false heartbeat and hold the cloud off the
Mac site's platforms until it's revoked; a hijacked Terraform apply, which can read the
signer's parameters. Records are signed, but a stolen record key can forge them: they
mislead a reader and authorise nothing.

## What the operator's infrastructure provides

The CI kit's Terraform and each site's configuration values belong to the operator and
live outside this repository. The launcher and the signer expect:

- **The CI bucket**, apart from the backup bucket, public access blocked, encrypted.
  Prefixes: `mac/`, `cloud/` (each site's `records/`, `outputs/`, `guests/`, `signer/`, and
  the Mac site's `heartbeat.json`), `requests/` (the operator's), `signer/outcomes/`,
  `bootstrap/`, and `machines/` (each machine's report, [the signer](signer.md#the-machines-reports);
  no lifecycle expiry: each machine rewrites its own). Lifecycle expiry after `keepDays` on `*/records/` and `*/outputs/`, the same
  number the sites' configurations hold (one Terraform input, written to both), and a
  shorter one on `*/guests/` and `requests/`.
- **The Mac site's role** (Roles Anywhere, the CI certificate): list, read and write under
  `mac/`; list and read `requests/` and `signer/outcomes/` (for `report`'s tripwire);
  `autoscaling:SetDesiredCapacity` on the signer's group.
  Nothing else: no parameter, no instance.
- **The cloud launcher's role:** list, read, write and delete under `cloud/`; read
  `mac/heartbeat.json`; list and read `requests/`, `bootstrap/` and `signer/outcomes/`; `ssm:GetParameter` on
  its own parameters (fetch keys, known hosts, its record key, the job secrets, the ping
  URL) and their KMS key; `ec2:RunInstances` with the guest launch templates alone, with
  `ec2:CreateTags` on launch; `ec2:DescribeInstances`; `ec2:TerminateInstances` on
  instances tagged `ci:site=cloud`; `iam:PassRole` for the guest role;
  `autoscaling:SetDesiredCapacity` on its own group and the signer's.
- **The guest role:** read, write, list and delete under
  `cloud/guests/${aws:userid}/` alone.
- **The signer's role:** `ssm:GetParameter` on its four parameters alone (the only role
  that can read them); `s3:GetObject` on its own program, the exact `bootstrap/` key its
  launch template names (and `kms:Decrypt` with the bucket's key, if it has its own); read
  and delete `mac/signer/*` and `cloud/signer/*`; read `machines/*`; write `signer/outcomes/*`;
  `autoscaling:SetDesiredCapacity` on its own group.
- **Launch templates:** guests per platform, size and zone, one template per zone (the
  site's `ec2.templates` lists them in the order they're tried), each with the cloud image, no inbound rule,
  IMDSv2 required with a hop limit of 1, a public address for egress, the disk deleted
  on termination, terminate on shutdown, the guest role); the launcher and the signer
  (the arm64 cloud image, terminate on shutdown, user data as above, with the signer's
  `deadlineSeconds` 600); an image builder
  (stop on shutdown) for `linux.sh ec2`.
- **Two Auto Scaling groups** of 0 to 1 (the launcher, the signer), and an EventBridge
  Scheduler rule that sets the launcher's to 1 every 10 minutes before the Mac site and every
  30 after.
- **Parameters** (SecureString): each fetch key and known-hosts list, the cloud record key,
  `pipeline` (the update pipeline's secret), `code-scanning-token`, the ping URL, and the signer's four (its signing
  key, the App's private key and client id, the publish switch).
- **The Mac site's configuration file**, the cloud's (inside the launcher's user data) and the
  signer's ([site configuration](site-config.md), [the signer](signer.md)).
- **Budget alerts** for CI.

## Setting up a deployment, in order

Nothing here runs until these are done.

1. Work from a checkout of a commit `blacksand verify` passes.
2. Apply the CI kit's infrastructure: bucket and
   lifecycle, roles, launch templates, the two groups at 0, the timer, the parameters'
   names, budget amounts. Choose `keepDays` (at least 8 with today's timers): the bucket's
   lifecycle and both sites' configurations take that one number.
3. Make one read-only deploy key per watched repository, and put each private key and the
   host's known-hosts lines in Parameter Store.
4. Make the cloud record key (`ssh-keygen -t ed25519`), put the private half in Parameter
   Store, and keep the public half for checking records
   (`node ci/launcher/main.ts verify RECORD --signers FILE --site cloud`).
5. Put the job secrets in Parameter Store: `pipeline`, the update pipeline's one secret
   ([its page](update-pipeline.md#the-secret)), and, only if CodeQL's licence condition
   holds, `code-scanning-token` (Code scanning write alone).
6. Build the two cloud images with `ci/images/linux.sh ec2` (one x64, one arm64), from an
   upstream image at least a day old, and put their ids in the launch templates. Qualify
   each image before it's used: boot it, and as `ci-job` try `su` to the upstream
   administrator with its published password (`admin`/`admin` on Tart's images) and
   `sudo -n true`. Both must fail. And as `ci-job`, with the jobs' `PATH`, `git --version`
   must be 2.56.0, the release the image builds (the jobs' floor is 2.55.0: Ubuntu's 2.43
   and Apple's 2.54 are under it, and the build itself fails on a git under the floor).
7. Read the Region's on-demand vCPU quota, and ask for a raise to run two guests and the
   signer together.
8. Upload the launcher's program to `bootstrap/` and put its SHA-256 in the launcher's
   launch template.
9. Add a `ci` check to a Healthchecks.io account, and put
   its ping URL in Parameter Store.
10. Let the timer wake the cloud launcher, and read its first records. Turn off each
    Actions workflow as its job is accepted, and confirm the paid Actions budget is $0.
11. For the signer: keep or make the evaluator's key (if new, sign it into
    `.allowed_signers`); put it, the App's private key and client id in Parameter Store;
    give the App Contents write on this repository alone, and let it push to `main` as a
    plain fast-forward under `main`'s rules, with no bypass actors (no force-push, no
    deletion, for the App as for everyone); run the signer's negative tests; then set the
    publish switch to `true`. Until then, sign pins by hand.
12. When the Mac site is ready: make the `ci` user; install Tart and Softnet (after their
    24-hour wait); build the base images with `ci/images/linux.sh tart` and
    `ci/images/macos.sh tart`, put each name and the digest the script prints in the
    configuration, and qualify each as in step 6. Then qualify Softnet itself, with the
    Tart and Softnet versions the Mac site runs (their `@host` rules are what keeps a guest off
    the host): on the Mac site, listen on the vmnet bridge's address (the guest's default
    gateway; `nc -l <gateway address> 8000`, say), start a guest with the same Softnet
    options the launcher passes (`ci/launcher/tart.ts`, `SOFTNET`), and from it try that
    listener (`nc -z -w 5 <gateway> 8000`). It must fail. In the same guest, DHCP must have
    given it an address, a name must resolve, and an HTTPS fetch of a public site must
    work. If the listener answers, or DNS fails, stop: no guest starts on the Mac site until the
    Softnet options are corrected and this passes. Issue the Mac site's CI certificate from the offline authority;
    make the Mac site's record key; write its configuration; and start the launcher from a
    checkout `blacksand verify` passes, with launchd, as `ci`:
    `node ci/launcher/main.ts run --config <file>`. Move jobs to `linux-arm64` one group
    at a time: a job together with the jobs it needs, never split across sites (today
    `report`, `evaluate` and `evaluate-check` move as one). Then lengthen the timer's
    interval to 30 minutes.
13. Each month, rebuild the images. Each quarter, stop the Mac site's launcher for an hour and
    watch the cloud take a job, then stand down.
