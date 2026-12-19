# Dependency age, red flags and the owner's approvals

> **Historical design.** The current updater uses [continuous npm protection](how-updates-arrive.md#continuous-npm-protection).
> Its registry checks do not inspect every tarball for install hooks.
> It restricts which packages can run scripts during installation.
>
> This older design covered the evaluator, pin-check, self-update, device tool reviews, the provider lane and every build. It referenced
> `tooling/blacksand-t3/lib/gates.mjs` (`dependencyAgeGate`, `redFlags`, `providerGate`),
> `tooling/blacksand-t3/lib/dependency-approvals.mjs`,
> `tooling/blacksand-t3/lib/dependency-approvals.json`. Tests:
> `tooling/blacksand-t3/test/dependency-red-flags.test.mjs`,
> `tooling/blacksand-t3/test/dependency-approvals.deep.test.mjs`,
> `tooling/blacksand-t3/test/provider-lane.test.mjs`.

Every dependency version a release adds over the pinned release passes two checks
before any machine builds it. Pin-check, every machine's self-update and the build
apply the same checks the evaluator does. This is the one rule for waiting: every
upstream follows it, the provider CLIs included ([below](#provider-clis)).

## 24 hours old

A new dependency version must have been on npm for at least 24 hours. Most hijacked
npm releases of 2025 were caught and pulled within a day. So 24 hours keeps
Blacksand close to upstream's nightly releases while still waiting out most of
those. `BLACKSAND_T3_MIN_AGE_DAYS` sets the age, in days (default 1). The same
minimum applies to device tool closures and to what the security overrides add.
Only the [security fast lane](fast-lane.md) lets a younger version through, and
nothing else does. Provenance is no reason to wait less. In October 2026, a
modified workflow published malware with valid provenance.

## Red flags

A stolen-token release often looks different from the versions before it. A new
version that shows any of these red flags waits for the owner's approval, however old
it is. blacksand-t3 compares it with the versions of the same package that the pinned
release already uses:

| Flag | What it means |
|---|---|
| `baseline-unavailable` | npm no longer sends a readable manifest for one of those versions, so the comparison can't be made in full. It's held, never narrowed to the versions left. |
| `new-publisher` | An npm account published it that published none of those versions. |
| `provenance-dropped` | One of those versions carried npm provenance, and this one doesn't. |
| `repository-changed` | It declares a repository none of those versions declared. |
| `install-script-added` | It has an install hook (`preinstall`, `install`, `postinstall`, or a `binding.gyp` build) none of those versions had. |
| `new-package-install-script` | The package is new to the release and has an install hook. |

A package new to the release without an install hook isn't a red flag. The report
lists it as a new dependency.

The publisher, provenance and repository come from the npm registry's metadata for
each version. Where install hooks are read depends on whether they can run:

Install hooks come from the package itself, for every added version: its tarball,
checked against the integrity npm states for it. A publisher writes the registry's
metadata separately from the tarball, and pnpm runs what the tarball says. Which
packages may run scripts is upstream's configuration (its `allowBuilds`, and a
pnpmfile can change that), so the gate doesn't rely on it. Only the tarball's file
list and its `package.json` are read, and nothing in it runs. A `binding.gyp` without
an `install` or `preinstall` script counts as a hook (pnpm and npm run `node-gyp
rebuild` for it), and so does a `.hooks/` folder. Earlier versions' tarballs are read
only when the new version has hooks. A tarball that can't be fetched or read, or that
isn't one package folder with one `package.json`, holds the release.

So that an hourly check of a held pin doesn't download the same tarballs again, an
install keeps each tarball's hooks in `state/tarball-hooks.json` in the clone. Entries
are keyed by the tarball's verified integrity (sha256 or stronger), and the file holds
at most 5,000 of them. Only the owner's account writes it, and only on an install whose
upstream builds run as the separate build account, which can't write the clone. The
build account, CI and any install or checkout that builds as you keep hooks for the
current run only. A missing, unreadable or malformed file or entry is ignored, and the
tarball is read again.

As a second line, the staged production install refuses an `allowBuilds` that lets any
package outside `DESKTOP_BUILD_SCRIPTS` (in `lib/rules.mjs`) run scripts, before
anything is installed.

Device tools get the same flags. The tool is compared with the last reviewed version
of it. Each package in its kept lockfile is compared with the versions of that package
in the last reviewed version's kept lockfile. The lockfile under review is never its
own baseline. If no lockfile was kept before it, only an install hook flags a package.

A switch to npm trusted publishing shows up as `new-publisher`, because the publisher
becomes "GitHub Actions". An approval clears that exact version, not later ones. A
later version from the new publisher passes without its own approval only when the
release it's measured against already has a version from that publisher. That
release is the pin a machine already trusts:

- An owner-signed pin change trusts the release it pins on every machine, a fresh
  clone included. After approving a publisher change, the owner signs a pin to a
  checked release that has the approved version. This is the usual path, because the
  owner signs pins today.
- An evaluator pin is measured against the pin before it, so it can't vouch for
  itself. A machine that took the evaluator's pin with the approved version measures
  later versions against it. A fresh clone, or a machine that skipped that pin, still
  measures against the older release. So it holds a later version until the owner
  signs a pin past the change, or approves that version too.

The fast lane never clears a red flag. It waives only the age.

## Provider CLIs

Each provider CLI `pin.json` pins (its `providers` section,
[provider updates](provider-updates.md)) moves under the same two checks, with the same
code (`providerGate`): a new version must have been on npm for at least 24 hours, by
npm's own publish time, and show no red flag against the version pinned before it. It
must also be newer, and on the package's default channel: at or below its `latest`
tag, with no prerelease. The evaluator proposes the newest version that passes, the
check and every machine judge it again. Only the [security fast lane](fast-lane.md#the-fast-lane)
waives the age, with the same checks as for a dependency: a curated fix for an advisory
open against the pinned version, on the same release line, that no source still flags,
from the usual publisher. It never clears a red flag, and `BLACKSAND_T3_MIN_AGE_DAYS`
can't set the wait below 24 hours. A red flag holds a provider version until the owner
approves that exact version and flag in this file, as for any dependency.
`blacksand updates` lists it, with the entry to add.

## Approving a held version

The evaluator's report has a section called "Held for the owner's approval". For
each held version, it gives the flag, what the earlier versions showed, what this
version shows, and the exact entry to add. Add the entry to
`tooling/blacksand-t3/lib/dependency-approvals.json`, write a reason, and sign the
commit:

```json
{
  "approvals": [
    { "package": "seroval@1.7.10", "flag": "new-publisher", "reason": "moved to npm trusted publishing from its own repository" }
  ]
}
```

- An entry clears one flag on one exact version. A version with two flags needs two
  entries. A version range, an unknown flag or a missing reason makes the file
  unreadable, and an unreadable file holds everything back.
- The evaluator and pin-check read the file on `main`. Every machine reads it at the
  tip it verifies.
- Only an owner-signed commit can change the file. An evaluator-signed commit may
  change `pin.json` and nothing else ([self-update](self-update.md)), so the
  evaluator's key can't approve anything.
- `--metrics` records the same evidence and entry for each held version, under
  `candidates[].flagged`.
