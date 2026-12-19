# How updates arrive

> **Applies to:** every role, macOS and Linux. Host updates apply to macOS.

Every update is built from upstream source through the
[build pipeline](../building/pipeline.md). blacksand-t3 never downloads a prebuilt T3
app or server. The build still downloads what upstream's build does, which is
Electron's prebuilt runtime and npm packages. Some of those packages fetch prebuilt
native binaries.

## Which release you get

The signed policy in `pin.json` makes nightly a floating channel. Each online
check targets the newest canonical tag at least six hours old, subject to the
signed floor. A pinned channel uses its exact signed release.

If you skip a week, the updater checks the newest eligible source tree against
all rules and compares dependencies with your installed build. It skips
intermediate releases. A clean target goes straight to verification. If the
target is blocked, you keep your running build and get one review covering
the problems still present. Issues already fixed upstream need no action.
An earlier staged build stays on disk and cannot take the target's place.
First installs retain their recovery path to the signed floor.

The sidebar shows an amber warning until you choose **Acknowledge**. The small
amber dot still opens the details. A different finding or release restores the
warning. **Review in worktree** opens one prompt for all broken rules on that
commit. Security holds require maintainer review. Acknowledging a warning
never approves an update. **Check again** refreshes the target.

## Release and dependency checks

The nightly tag and package waiting periods run concurrently. The updater
uses the tag's Git creation time and npm's publication times. A new version
of a package in the baseline waits 24 hours, even for a patch. A package name
absent from the baseline waits 72 hours. If a dependency has already aged
when the tag appears, only the release wait remains. The signed policy can
specify a different tag wait. Provider tools have their [own policy](provider-updates.md).

The updater checks registry integrity and compares publishers, declared repositories
and provenance with earlier locked versions. Publisher changes, lost provenance,
repository changes, unknown publication times and integrity mismatches stop
an update for review. Each build also checks the workspace resolution after
overrides and the packager's production resolution before frozen installation.

The workspace ignores project pnpmfiles during resolution and frozen install
so a hook cannot broaden install-script permissions. Production staging uses
a trusted pnpm hook. For each dependency or optional dependency it prefers
the same parent’s verified choice if the requested range still allows it.
Otherwise it picks the newest compatible version in the verified workspace.
Peer ranges, aliases and requirements without a provable match stay with
pnpm. Every resolution still passes the staged checks before installation.
This avoids a second upgrade during packaging while letting the next
workspace update bring in new versions.

## Continuous npm protection

The scheduled updater and manual online checks reassess the installed version
even when the upstream commit is unchanged. They compare direct and transitive
npm versions locally with the [OSV npm export](https://google.github.io/osv.dev/data/#downloading-recent-changes).
The advisory service sees requests for public data and advisory IDs. Registry
checks still request npm metadata for changed packages. The first refresh
downloads a full export. Later checks fetch changes, with a full refresh after a
week or a gap in the change list. The owner cache in
`~/.blacksand/t3/state/advisories.json` is shared across worktrees and separate
from compiled output. Online checks can reuse a refresh for five minutes.

The [Everblack policy](../../../everblack/README.md) classifies advisory matches.
Malware, signed revocations and unknown severity block installation.
Unreviewed high and critical findings also block. For high, critical and
moderate findings, T3 looks for the smallest newer stable version on the same
compatible release line that satisfies the workspace and every known parent
range. It also tries low findings during builds. Optional repairs must be
compatible with dependency versions already locked. Unresolved moderate and low
findings stay visible. Registry requests can include affected packages and
their direct parents so T3 can check their declared version ranges.

T3 checks the candidate against OSV, publisher, origin, age and integrity rules.
It passes the exact version and digest to the builder, resolves with scripts
disabled, verifies the resulting graph, then installs frozen. A production-only
addition can trigger one more checked resolution during staging. No automatic
repair edits the signed overrides or approves an exception.

When a safe version requires an incompatible API, a maintainer can review a
migration in [protection.json](../../lib/protection.json). Verify the new
tarball against its signed release provenance and test each consumer first.
Record the old and new identities and digests, publishing accounts, repository,
source commit, evidence and expiry. Bind each consumer to its exact version,
digest, declared range and existing or reviewed pnpm patch. Keep adaptation
patches under `lib/files/migrations`.

T3 considers this review only for a flagged transitive dependency. It prefers
a compatible fix, scopes the pnpm overrides to the reviewed parents and checks
the resolved edges and patch hashes before installing. New consumers, changed
bytes, expired reviews and new blocking advisories require another decision.
Once upstream removes the affected version the review does nothing. Remove
unused reviews and patches when the supported floors no longer need them.

If the installed commit needs a repair, a scheduled update can rebuild that
same commit, even while a newer nightly is held. A repair still goes through
the full build, endpoint scan, tripwire and activation checks. The receipt
binds the staged inventory to the install it repairs. A newer eligible release
takes precedence.
Run `blacksand t3 status` to see the installed version's last assessment.
An installed finding raises a warning without closing the app or preventing
a verified repair. Older installs have only an upstream lockfile until rebuilt.
That fallback cannot reconstruct past overrides or stage-only dependencies.

The activation receipt binds the inventory to the staged artifact. Restart
rechecks the inventory against current local policy and advisory data.
The explicit restart action can refresh the data. A normal launch stays
offline and leaves the update staged when the snapshot is missing, corrupt or
at least four hours old. Run an online check to refresh it. Rollback also
requires current data. Offline polls never download an advisory export.

## Maintainer actions

Use the normal signed repository review for `lib/protection.json`. Revoke
an exact 40-character commit in `revokedReleases` or an exact `name@version`
in `revokedPackages`. To ship a repair before upstream does, use the existing
`lib/overrides.json` mechanism. A replacement goes through the same checks.

Each entry in `reviews` requires `pkg` (exact name and version), `integrity`
(the registry SRI digest), `scope`, `reason` and `expires` (UTC timestamp ending
in `Z`). An `age` review waives only the publication wait. A `publisher` review
covers the identity change. For a confirmed inapplicable advisory, record
its exact GHSA or CVE ID as the scope and include nonempty `evidence` explaining
why the affected code cannot apply. No review clears malware, unknown severity, revocation
or an integrity mismatch. Missing or expired approval leaves the check in place.

## Tracks

The signed policy currently configures nightly. An unconfigured track requires
`--unpinned`. Its release soak defaults to 24 hours and can be set with
`--soak-hours` or `BLACKSAND_T3_SOAK_HOURS`. A pinned track always builds its
signed release unless you explicitly select a tag or commit with `--ref`.

## The hourly check

Each machine's updater runs hourly. It takes new signed commits from `main`
([self-update](self-update.md)) and checks for a new eligible release. A change
to the updater or its rules can also trigger a rebuild of the same release.

- If the app is closed, the new build installs right away.
- If the app is open, the build waits, and the update button offers a restart into it.
- To change the schedule, run `blacksand t3 schedule --day daily`, or pass a weekday
  and `--hour`. `blacksand t3 unschedule` stops scheduled updates.

The app checks for updates automatically at startup and every 4 minutes. These checks
only read local state. They use the most recent online selection while it still
matches the newest eligible tag in the local mirror. Only checks you start use the network. Provider
CLIs are no exception: the server installs the versions `pin.json` pins, and asks no
registry ([provider updates](provider-updates.md)).

## The update button

The button is in the sidebar, the app menu, and **Settings → About**.

1. **Check for updates** first takes any newer signed `pin.json` and code from `main`.
   Then it fetches upstream's tags. If there's a newer release, the button shows it,
   with upstream's commit titles as release notes.
2. **Download** builds exactly the commit the check offered (`update --expect-sha`).
   If the approved release has moved since the check, it refuses and asks you to check
   again. A progress ring tracks the build.
3. **Restart** installs only the build the app announced (`apply --expect-sha
   --expect-blacksand`). If a different build was staged in the meantime, it stays
   staged.

The app offers a waiting build as a download, not a restart, if a different blacksand-t3
commit than this clone's made it. The download rebuilds it. That happens, for
example, when a self-update landed and its rebuild failed. Neither a restart nor
`blacksand t3 launch` installs that build.

## Review before you restart

The version stamp lists upstream and Blacksand changes and omitted features.
Optional CLI diagnostics remain available while a build waits:

- `blacksand t3 drift` opens the [build report](upstream-rules.md#the-build-report).
  `blacksand t3 review` gathers the report and every upstream commit since your build
  for an agent to read. For each feature the build left out, ask whether to re-hook it,
  retire it or wait.

## Hosts

- **Hourly.** A host updates hourly like any machine, through a LaunchDaemon that
  needs no login.
- **Update everything.** This button in the desktop app drops a request into each SSH
  host's `/Users/Shared/blacksand/update-requests`. The request starts the host's
  updater, and the build usually takes 15 to 20 minutes. The app shows the host as
  "update requested", not updated. Nobody uses the app on the host, so the new build
  installs as soon as it's built.
- **A running server keeps its build until the next connection.** To move to the new
  build, let running turns finish. Then switch the environment off and on in
  **Settings → Connections → Environments**. Switching off stops the remote server,
  including work in progress, and the next start runs the installed build. Starting a
  connection also stops any server from a replaced build, with SIGTERM and then SIGKILL
  after 5 seconds. An automatic reconnect can reuse a live tunnel and stay
  on the old server, though. If pairing fails with an HTTP 500 right after a host
  update, an old server is still running. Switch the environment off and on.
- A [phone service](../remote-access/phone.md) restarts its server on the new build
  by itself, within seconds.
- To update by hand, run `blacksand t3 update` as the admin account that installed
  blacksand-t3.

## When a build fails or leaves something out

- **A failed build leaves the installed app alone.** You get a notification with the
  reason. The full log is in `state/blacksand-t3.log`, which only you can read. The
  update button offers the release again. Sometimes a build passes verification but
  can't be swapped in, for example when macOS's App Management protection blocks the
  swap. That build stays staged, and the installed one keeps running. Causes and fixes
  are in [troubleshooting](../troubleshooting.md#when-an-update-fails).
- **A build with features left out installs like any other.** The notification and
  the release notes name what was left out. The version stamp shows a hollow dot until
  a build has everything again ([upstream rules](upstream-rules.md)).
