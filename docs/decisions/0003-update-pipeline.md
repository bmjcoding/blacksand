# 0003. Evaluate every upstream once a day, under one 24-hour rule, with a morning message

- **Status:** accepted on 2026-11-11.
- **Extends:** 0002, the CI engine, whose job table holds this pipeline's timers and whose signer
  moves its pins.

## Context

Every machine running blacksand-t3 updates itself hourly from signed commits on `main`,
re-checks a pin's gates, rebuilds from source and installs. An evaluator ran hourly, proposed
the newest upstream T3 nightly that passed every gate, and signed the pin with a key that may
only move the pin forward. Alerts opened GitHub issues. Provider CLIs waited three days before
they updated; new dependency versions waited 24 hours, and red flags waited for an exact
approval signed with an owner key.

The aims: no three-day wait; a nightly evaluation of every upstream Blacksand tracks; updates
reaching every client and device from that; and each morning either updates waiting or a
message about something new that needs an approval. An on-demand update to the latest release
that doesn't turn off the auto-updater stays.

## Decision

**One nightly run evaluates every upstream; an hourly watch lets a security fix skip the wait;
one 24-hour rule applies to every upstream; and a fixed-text push message arrives each
morning.**

- **The upstream table** (`ci/upstreams.json`): one row per upstream, naming where its releases
  are listed, where its pin lives, who may move it, and which client installs it. "Every
  upstream" means every row, and a test fails if a row's pin no longer resolves.
- **Who moves what:** an upstream moves by itself only if its pin is a data file the evaluator's
  key may change and the client that installs it re-derives the gates first. That covers T3 Code
  and its dependency tree, the device tools, and provider CLIs whose installer takes an exact
  version, which get a `providers` section of `pin.json`. Everything else (provider CLIs with no
  exact installer, the sandbox's agent binaries, pnpm, Node, Rust and the dev dependencies)
  waits for a commit signed with an owner key.
- **The nightly run** is three jobs on the engine: `evaluate`, in a hostile guest with no
  secret, builds and smoke-tests T3 candidates and walks the table, and its output is only a
  proposal; `check`, in a fresh guest that runs no upstream code, re-derives every gate and
  writes the checked pin and the held list; and the engine's signer signs one pin-only,
  forward-only commit. While the publish switch is off, the checked pin waits for an owner
  signature instead. Its start is an input.
- **As-needed runs:** a push to `main` that changes an approval file or a rule, or the hourly
  watch finding a fix upstream for a high or critical advisory open against the pin, starts a
  full run. These decisions are made from `check`'s and the watch's outputs and from git, never
  from an earlier `evaluate` output, which hostile code could have written. A run can still be
  requested by hand.
- **One rule for waiting:** every upstream, provider CLIs included, follows the 24-hour and
  red-flag rule already shipped for dependencies. A provider's pin is the newest version on its
  default channel that is 24 hours old and shows no unapproved red flag against the version
  pinned before it (a new publisher, dropped provenance, a changed repository, an added install
  hook). `check` re-derives that, and each device re-derives it again with the same gate code
  before it takes the commit. Devices install the pinned versions, forward only, when the
  provider is idle. The three-day constants go, in the same change that adds the provider
  red-flag check. The servers' automatic registry polling is deleted. The only exceptions are the
  security fast lane and "Update to latest", which stays as it is and doesn't turn the
  auto-updater off. Provenance never shortens the wait.
- **The provider lane** is its own change: the evaluator, pin validation in both verifiers,
  self-update, the gates and the server's updater. The change that teaches the verifiers lands,
  and devices take it, before any pin uses the new section.
- **The hourly watch** (`report`) runs on the verified tip of `main`, runs no upstream code, and
  holds the pipeline's one secret. It reads advisories against what's pinned, and the latest
  check and signer outcomes, and sends what's new. It's the alerts job with a push message
  added, and it pings two outside checks: hourly, and when the night finishes. The signer's
  outcome records go to that one job, read-only, and a job may read another job's last outputs
  without waiting for it.
- **The message** is fixed text built by `report`: what was released, what's ready for an owner
  signature, and what's held (for an approval, a fix, or only time). It's a doorbell: nothing
  reads a reply, and the device that shows it holds no Blacksand key. `report` hands it to a
  messenger, and a message counts as delivered only when the messenger accepts it; otherwise the
  hourly check fails and the message is sent again the next hour. The morning digest goes at
  the next hourly watch, up to an hour after the night's check.
- **The approval:** `blacksand updates` works out what's held from a verified clone and public
  sources, shows the evidence, and writes the exact entry. A commit signed with an owner key is
  the approval.
- **The devices** are unchanged: each polls `main` hourly, takes only signed commits, re-derives
  the gates, builds from source, and installs, or waits for a restart if the app is open. Nothing
  is pushed into a device.
- **No assistant bot approves anything,** and no messenger holds a Blacksand key or reads a reply
  into Blacksand.

```text
 OWNER KEY   on a trusted machine (never on a phone, in CI or in a bot)
   |  read the morning message; run `blacksand updates`; sign the exact entry
   v
+=== TRUST BOUNDARY: the CI engine (0002) ===============================================+
|  nightly timer --> [evaluate: hostile guest, no secret] --> proposal                     |
|                    [check: fresh guest, no upstream code] --> checked pin + held list    |
|                    [signer: evaluator key; pin-only, forward-only commit] --> main       |
|  hourly timer  --> [report: verified tip, one secret] --> messenger --> reader           |
|                                                       --> outside checks (hourly, night) |
+==========================================================================================+
        |
        v  signed commits on main
+=== TRUST BOUNDARY: each device ===+
| polls hourly; takes only signed    |
| commits; re-derives every gate,    |
| providers included; builds; installs|
+====================================+
```

### Alternatives considered

- **A six-hour evaluation of changed inputs as well as the nightly run:** under an hourly
  schedule the pin moved about once a day, so cadence wasn't what held updates back; gates and
  rules were. More runs add cost and rebuilds, not updates.
- **No age wait on a provider's first-party release:** a provider CLI can read provider logins,
  and the dependency rule exists because most hijacked releases are pulled within a day. One rule
  for every upstream keeps a wait that needs no trust.
- **Each device picking the newest provider release itself:** devices then don't share one
  fail-closed pin, and a pulled release isn't stopped by an allowlist.
- **A message only when something is held:** a clean night and a broken message path then look
  the same.
- **A GitHub notification as the morning message:** it ties the notice to the code host and its
  notification settings.
- **An assistant bot as the approver:** approving would need a key or a reply channel into
  Blacksand; approval stays a signed commit.
- **Approving from a phone:** any listed signing key other than the evaluator's has full owner
  authority, so a phone key would be a second owner key.
- **An unattended nightly run on the machine that holds the owner key:** it would run hostile
  upstream code next to that key.

## Consequences

- **Security:** the evaluator's key can move only `pin.json` forward, now including provider
  versions, and every device re-derives every gate before it takes a pin. Hostile upstream code
  runs only in a guest with no secret; the job that decides on extra runs never reads that
  guest's output. The message carries no authority, and the device that shows it holds no key.
  Not protected against: a provider release that's 24 hours old, has no red flag and passes the
  gates but is malicious; a provider's own dependencies, bounded only by date; native downloads
  checked only by the vendor's installer; the messenger's vendor reading the message text.
- **Failure and recovery:** the pipeline holds no state it can't recompute from git, the
  registries and the clock. A missed night leaves devices on the last good pin, since a pin is an
  allowlist. A failed message pings the outside check and is sent again the next hour; silence
  from either outside check is an alarm. A routine update is up to a day behind upstream, and
  about two days for a release under 24 hours old at the run. A desktop left open keeps its old
  provider CLIs until its next restart.
- **Cost:** a nightly run and a short hourly watch on the CI engine, and two checks on a hosted
  monitor's free plan.
- **What an operator runs:** reading one message each morning; on a night with a question,
  `blacksand updates` and a signature, minutes each; signing each checked pin until the engine's
  signer passes its tests; signing a prepared change for pnpm, Node, Rust or the sandbox image
  when one is listed.
- **Lock-in:** the pin is a git commit; the jobs run on either site of the engine or by hand; the
  messenger is one call in `report`.

## Revisit when

- A month of messages shows how often mornings carry a question.
- A provider ships a release that's malicious and older than 24 hours, or a vendor changes its
  update controls.
- The messenger's vendor changes its terms or prices, or the message text needs encrypting.
- A new client joins: it needs its own pin file, a re-check on the client, a row in the table and
  a trust rule signed with an owner key.
