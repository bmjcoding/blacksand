# Provider CLI and agent updates

> **Applies to:** every account that runs a blacksand-t3 server, macOS and Linux.

The agent CLIs, such as Claude Code and Codex, aren't part of the blacksand-t3 build.
They update separately.

## The provider lane: pinned versions

Each provider CLI the server can install at an exact version has its version pinned in
`pin.json`, in a `providers` section, by npm package: Claude Code
(`@anthropic-ai/claude-code`), Codex (`@openai/codex`), OpenCode (`opencode-ai`, and
`@opencode/cli` for its second generation), Grok (`@xai-official/grok`) and Pi
(`@earendil-works/pi-coding-agent`). Every build carries the pinned versions, and the
server installs exactly those. It never asks a registry or a vendor's channel which
version to take.

Every upstream follows one rule for waiting: a version must have been on npm for at
least 24 hours, and show no red flag against the version pinned before it that the
owner hasn't approved ([dependency approvals](dependency-approvals.md#red-flags)): a new
publisher, dropped provenance, a changed repository, or an added install hook.
Provenance never shortens the wait, and nothing makes it zero. The only exceptions are
the [security fast lane](fast-lane.md#the-fast-lane), for providers as for dependencies,
and **Update to latest**, below. The fast lane takes a provider version under 24 hours
old only when a curated source states it fixes a high or critical advisory open against
the pinned version, on the same release line, no source still flags it, and its
publisher, repository and provenance continue the pinned version's. It never clears a red
flag. The evaluator, the check and every machine apply it, from the pinned versions'
own advisories.

- **The evaluator proposes.** Each night it moves each pinned provider to the newest
  version on npm's default channel (at or below its `latest` tag, no prerelease) that
  passes that rule, measured against the version pinned now. A provider moves whether or
  not T3 Code does. One that can't be evaluated stays where it is. A pin is an
  allowlist: if a night is missed, providers stay where they are.
- **The check re-derives it** from npm's metadata, with the same gate code
  (`lib/gates.mjs`, `providerGate`), before the signer signs the commit.
- **Each machine re-derives it again** before it takes the commit
  ([self-update](self-update.md)). A version npm doesn't have, or that isn't newer, is
  refused. One that's too young, above the `latest` tag, or flagged is held until it
  passes.
- **Only the owner writes a provider's first pin**, and only the owner can drop one. The
  `providers` section itself, even empty, is the owner's to add, and once there it stays.
  The evaluator's key may only move a pinned provider forward, in a commit that changes
  `pin.json` and nothing else.
- **No setting shortens the 24 hours.** `BLACKSAND_T3_MIN_AGE_DAYS` can lengthen the wait,
  never shorten it below 24 hours for a provider, in the evaluator, the check, every
  machine, and the owner's first pin alike. Only the security fast lane does, as above.
- **Every newer version is judged**, newest first, until one passes: an eligible version
  is never hidden behind newer held ones.
- **The hourly watch scans the pinned versions** for advisories, each provider's own
  repository's included. A high or critical advisory whose fixed version is on npm
  starts an evaluation without waiting for a T3 release; the fast lane decides there
  whether a young one can be taken.
- **A provider the evaluation didn't move**, though the check found a version that
  passes every check, is said in the morning message as a fix, as an unpinned T3
  release is.

A held version shows in `blacksand updates`, with the exact approval entry, and in the
morning message, as does a provider move waiting for your signature, one released, and a
provider the night couldn't check (by name only) ([the update pipeline](../../../../docs/ci/update-pipeline.md)).

### Installing the pinned version

The server installs exactly the pinned version, forward only, when the provider is idle,
through its one update runner (rules `provider/automatic-updates` and
`provider/pinned-versions`). This is on by default:

- **When.** The server compares the installed version with the pinned one when it next
  refreshes that provider's status (every 5 minutes by default, while the app is
  connected). This reads no network: the pinned version is part of the build. A build
  with a newer pin arrives with the night's update, so one restart takes the app and its
  CLIs together. A desktop left open keeps its old CLIs until that restart.
- **Forward only.** An installed version at or above the pin reads as current, so
  nothing moves back. That includes a version you took with Update to latest.
- **Only while idle.** It runs only while no session of that provider is starting, open
  (idle or mid-turn) or still closing, and a session that starts while it runs waits for
  it to finish. So a CLI is never replaced under a session. A busy provider waits for a
  refresh after its sessions have closed (rule `provider/automatic-updates-idle`). Just
  before the command starts, after any wait for another update, it checks again that both
  settings below are on, the provider is still enabled, and the command is still one it
  runs by itself. If not, it runs nothing (rule `provider/automatic-updates-last-check`).
  It tries each version it runs once per server run, so a failing install doesn't repeat.
  An update the runner turns down without running anything, such as a version the
  compatibility manifest marks broken, isn't tried again until the provider's status
  changes at a later refresh.

It waits for any other update into the same place. To turn it off, turn off **Settings →
Maintenance → Automatic provider updates**. Turning off **Provider update checks** stops
it too, because nothing then compares the installed version with the pin.

Only installs whose updater can install an exact version update this way: npm, pnpm, and
the vendors' own installers for Claude Code, Codex and OpenCode (below). Homebrew, mise,
Pi's self-updater, Muse's launcher, native Grok, bun, yarn, Volta and Vite+ never do; they
keep Update to latest.

**Those providers are neither updated automatically nor reported.** No server checks
their versions any more, and the morning message doesn't list them: Muse, Kiro, native
Grok, and any provider installed with Homebrew, mise, Pi's own updater, bun, yarn, Volta or
Vite+. Nothing tells you a newer version is out; press Update to latest when you want one.
That's decided in [0004](../../../../docs/decisions/0004-morning-message-and-machine-reports.md):
reading each vendor's channel would put more hosts in reach, and npm's version doesn't
match a native install. A provider the pin doesn't name isn't updated. Codex's standalone
install doesn't update by itself while an older Codex app-server daemon runs from it.
Codex keeps that daemon's state in `~/.codex/app-server-daemon/`. Installing a specific
version deletes the marker that daemon needs to keep updating itself (below). The check
reads Codex's own state files, in the install's own `CODEX_HOME`, as Codex does, and skips
the update if it can't read them.

## Update now and Update all

The Update now button in Settings → Providers, and Update all, install the pinned version
the same way, whenever you press them. If the pin names no version for that provider,
nothing runs and Settings says so. An installer that can't install a specific version
gets no such update: Settings shows its command and says why, and it keeps Update to
latest (rule `provider/updates-exact-version`):

- **npm and pnpm.** They install exactly the pinned version, as `<package>@<version>`,
  never `@latest`. npm also runs with `--before` set to 24 hours ago, and pnpm with its
  minimum release age (24 hours) and `strict`, so neither takes a dependency younger than
  the one rule allows. A pinned version the security fast lane took under 24 hours old
  (the build reads its publish time from npm and carries it) is excepted alone, never
  its dependencies:
  - pnpm adds `--config.minimum-release-age-exclude[]=<package>@<version>` for exactly
    that version, keeping `strict` and the 24 hours for everything it pulls in. An exact
    spec alone doesn't get past pnpm's age rule.
  - npm's `--before` covers the whole install and can't except one version, so npm
    installs nothing until that version is 24 hours old, then installs it as usual. Settings
    says so. Its `--before` never moves. A provider installed with pnpm, or a native
    installer (no age flag), takes the fix at once; Update to latest is always there.

  If the build couldn't read the publish time, the install keeps the 24-hour rule and
  waits.
- **bun, yarn, Volta and Vite+.** These can't hold a provider's dependencies to a
  minimum age, so they get no pinned update. Settings says so. Update to latest still
  runs their own install, or you can install the provider with npm or pnpm to have it
  updated automatically.
- **The vendors' own installers.** For Claude Code, Codex and OpenCode, native and npm
  releases share version numbers, so the pinned npm version is the native version. The
  update passes it to the vendor's updater:
  - Claude Code (`~/.local/bin/claude`): `claude install <version>`, never
    `claude update`.
  - Codex's standalone install: `codex update` with `CODEX_RELEASE=<version>`, which
    Codex's installer installs.
  - OpenCode (`~/.opencode/bin/opencode`): `opencode upgrade <version>`.
- **Grok.** Installed with npm or pnpm, it updates through npm or pnpm, as above (rule
  `provider/grok-npm-updates`). Installed with Grok's own installer, its builds aren't
  npm's, so no pin names them: Update to latest only. (A gated update could narrow
  Grok's own version range to one version, but a minimum Grok's own config requires,
  `required_minimum_version`, would still win.) Installed any other way, or with a
  Homebrew cask: Update to latest only.
- **Installers that can't install a specific version.** `brew upgrade` takes whatever
  Homebrew's tap names, `mise upgrade <tool>` whatever mise resolves as latest, Pi's
  `pi update --self` whatever Pi's site names, and Muse's launcher whatever Muse's channel
  names. So does any updater a later T3 Code release adds, until blacksand-t3 knows how
  to give it a version. These get no pinned update. Settings shows the command and says
  why. For a provider on npm, it also says that an npm or pnpm install updates
  automatically. Update to latest runs them when you press it. Why:
  - Homebrew: `brew upgrade` has no version argument, and installing an older formula
    would mean maintaining a tap.
  - Pi: `pi update --self` always asks `pi.dev` for the latest version. Install Pi with
    npm or pnpm to have it updated automatically.
  - Muse: the launcher installs whatever Muse's channel names when it runs, and takes
    no version. Installing an exact Muse build would mean T3 doing the launcher's work
    itself: its Meta sign-in, release manifest, checksum and install layout. That's
    too much code to keep in step safely.

## Update to latest

Each provider's page in Settings → Providers has **Update to latest**. It installs the
newest release now, without the pinned version or its 24-hour wait. It runs only when
you press it: never on its own, and never from Update all. It's a deliberate exception
to the one rule for waiting, so you can take a release the day it ships when you choose
to (rule
`provider/update-to-latest`). It runs the vendor's own update:

| Install | Update to latest runs |
|---|---|
| npm | `npm install -g <package>@latest`, without `--before` |
| pnpm | `pnpm add -g <package>@latest`, without the minimum release age (your own pnpm settings still apply) |
| bun, yarn, Volta, Vite+ | their own global install of the package |
| Claude Code (native) | `claude update` |
| Codex (standalone) | `codex update` |
| OpenCode (native) | `opencode upgrade` |
| Grok (Grok's installer, or any other install it updates itself) | `grok update` |
| Homebrew | `brew upgrade <formula>`, or `brew upgrade --cask <cask>` |
| mise | `mise upgrade <tool>` |
| Pi | `pi update --self` |
| Muse | its launcher, with `MUSE_SYNC_UPDATE=1`, as upstream runs it |

The background switches below stay set for these commands, and none of them stops an
explicit update. Anthropic's documentation says `DISABLE_AUTOUPDATER` "only stops the
background check; `claude update` and `claude install` still work" (only
`DISABLE_UPDATES` blocks them), and Claude Code's update command doesn't read
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. Grok reads `GROK_DISABLE_AUTOUPDATER`, and
OpenCode `OPENCODE_DISABLE_AUTOUPDATE`, only for their background checks. Muse's update
command sets `MUSE_NO_AUTO_UPDATE=0` for that one run, as upstream's does.

## Managed installs

T3 Code can install Antigravity's runtime and Codex for you (a provider's setup in
Settings → Providers). Nothing there runs or looks anything up until you press Install,
Update or Reinstall (rule `provider/managed-install-on-demand`):

- Antigravity installs Google's newest release, named by Google's release manifest and
  checked against its SHA-512. Like Update to latest, it's your choice, so it skips the
  24-hour wait. Upstream also looked the manifest up each time you opened the setup; that's gone.
- Codex installs the release T3 Code's source pins, checked against its SHA-256.

## The vendors' own auto-update settings

No update blacksand-t3 runs changes a vendor's auto-update setting:

- **Grok.** `grok update --version <version>` also writes `cli.auto_update = false` to
  your Grok config, so blacksand-t3 never runs it. Update to latest runs plain
  `grok update`, which doesn't write `auto_update`. Both write your Grok config
  another way, as any `grok update` does: a successful install by Grok's own installer
  always saves `installer = "internal"`, even over another installer named there. That's
  which installer Grok uses, not whether it updates itself.
- **Claude Code.** `claude install <version>` saves `autoUpdatesChannel` only when given
  a channel name (`latest` or `stable`), never a version. blacksand-t3 only gives it a
  version.
- **OpenCode.** `opencode upgrade` writes no configuration.
- **Codex.** Codex writes no setting either, but its installer keeps a marker of a
  standalone install that follows its latest channel
  (`~/.codex/packages/standalone/auto-update-version`). Installing a specific version
  deletes it, and `codex update` or Update to latest writes it again. Codex's
  app-server daemon only updates itself while that marker names its release. A daemon
  in its own package (`~/.codex/packages/app-server-daemon`) isn't affected. A daemon
  still running from the standalone package, an older layout, would stop updating
  itself after a pinned Codex update, so the automatic update skips that install. Update
  now there is your choice, and Update to latest writes the marker again.

## Background auto-updates

A CLI that updates itself in the background installs its channel's newest build,
however young, with no Update pressed. Every Claude Code, Grok, OpenCode, Muse and
Antigravity process blacksand-t3 starts runs with that CLI's switch turned off, set after the
instance's environment, so an instance's own environment can't turn it back on:

- Claude Code: `DISABLE_AUTOUPDATER=1` (rule `provider/claude-autoupdater-off`), as well
  as the switch for nonessential traffic
  ([privacy](../security/privacy.md#the-agent-clis)).
- Grok: `GROK_DISABLE_AUTOUPDATER=1`, for sessions, text generation and probes alike
  (rule `provider/grok-autoupdater-off`).
- OpenCode: `OPENCODE_DISABLE_AUTOUPDATE=1`, for its server, its version probe and
  `opencode upgrade` (rule `provider/opencode-autoupdate-off`). OpenCode's server mode
  doesn't update itself today; this keeps it that way.
- Muse: `MUSE_NO_AUTO_UPDATE=1` (rule `provider/muse-autoupdate-off`). Its launcher
  otherwise updates itself and Muse on any launch. Upstream sets it too, but an
  instance's environment could turn it back on.
- Antigravity: `AGY_CLI_DISABLE_AUTO_UPDATE=true` (rule `provider/antigravity-autoupdate-off`,
  as upstream sets it after 0.1.12: agy's documentation names `true`, and upstream found the
  `1` that 0.1.12 sets left its interactive CLI updating itself), on every
  ACP process T3 starts for an Antigravity instance: the managed runtime, or a custom or
  `PATH` executable. T3 drops the variable from the instance's environment before setting
  it, so the instance can't turn it back on. The managed runtime updates only when you
  press Install, Update or Reinstall in its setup ([managed installs](#managed-installs)),
  and a custom or `PATH` one when you update it yourself. An `agy` you start yourself,
  outside T3, updates as Google's settings say.

These switches are what keep the pinned versions inside blacksand-t3: the CLIs it
starts update only through the pinned updates and buttons above. They're set on each
process and nothing else. They change no setting of the vendor's, and a CLI you start
yourself, outside blacksand-t3, still updates the way its own settings say.

Codex and Pi, as T3 Code runs them, only say that an update is out. Kiro updates itself
in the background unless its `app.disableAutoupdates` setting is on. That's a setting in
Kiro's own files, not a switch blacksand-t3 can set on the process, and blacksand-t3
doesn't edit your settings. To turn it off, run
`kiro-cli settings app.disableAutoupdates true` in each account that runs Kiro.

## No version checks

The servers' automatic registry polling is gone. Before the provider lane, each server
asked npm's registry (and Claude Code's and Grok's release channels) every few minutes
for the newest version at least 3 days old, an accepted exception to the stripping of
outbound calls. Now the version a provider updates to is the one the build pins, and the
server's version check asks nothing (rule `provider/pinned-versions`). Upstream's lookup
code stays in its source, unreachable: the one function that called every lookup returns
the pin. blacksand-t3's own changes to those lookups (npm's 24-hour check, native Claude
Code's channel as a ceiling, and native Grok's first-seen record) are gone with them. **Settings → Maintenance → Provider update checks** now only compares
the installed version with the pinned one. The bundled model list stays bundled either
way. Muse's channel gives no publish date, so its check asked nothing before either
(rule `provider/muse-version-check-off`). Earlier builds kept records in
`~/.blacksand/t3/userdata/blacksand-muse-first-seen.json` and
`blacksand-first-seen.json`; nothing reads them now, and you can delete them.

## ACP Registry agents

ACP Registry agents install only as npm or PyPI packages, through `npx` or `uvx`. They
are held to the same 24 hours. npm runs with `--before`, and uv with `--exclude-newer`
(rule `acp-registry/installs-minimum-age`). The app marks an agent that ships only a
prebuilt binary as "not supported in T3 Code (blacksand)". blacksand-t3 never downloads such
a binary, reuses one from an earlier download, or puts one on the terminal's `PATH`
(rule `acp-registry/no-prebuilt-binaries`).



## Turning the lane on: the owner's first provider pin

A machine refuses an evaluator commit whose pin it can't read, and stays refused while
that commit is on `main` ([self-update](self-update.md#limits)). A machine running code
from before the provider lane can't read a `providers` section. So the order is:

1. The owner signs and pushes the change that teaches the verifiers the `providers`
   section. `pin.json` has no `providers` yet, so every machine takes it as it is, and
   the servers install no provider by themselves until step 3.
2. Wait for the machines' reports, not a check by hand
   ([0004](../../../../docs/decisions/0004-morning-message-and-machine-reports.md)):
   every machine on the signer's list (the desktop, each SSH host, and each phone service
   host) writes the verified commit it runs to its own key in the CI bucket
   ([the machines' reports](../../../../docs/ci/signer.md#the-machines-reports)). When
   every listed machine's report names a commit at or after step 1's, go on. The signer
   applies the same wait to every provider move after this, so a machine that's off, or
   can't self-update, holds the provider lane back (and nothing else) until it reports or
   leaves the list. **The reports' write path isn't built:** none of these machines can
   write to the CI bucket today, and how they will is the owner's choice, still open.
   Until it's built, the signer holds every provider move, and step 3 waits.
3. Only then, the owner writes the first pin of each provider, in a commit they sign:
   `blacksand t3 provider-pin --provider @openai/codex`, once per provider. It writes
   the newest plain version on npm's default channel at least 24 hours old, and prints
   the evidence later versions are measured against: publisher, provenance, repository
   and install hooks. Review it, sign it, push it. From then on the evaluator moves each
   pinned provider forward nightly.

The evaluator can't skip step 3: its key may not write a provider's first pin, and the
signer, the check and every machine refuse a commit that tries. A machine that missed
step 1 and wakes after step 3 refuses the first evaluator commit that carries
`providers` until it's updated by hand (`git pull` in its clone, then
`blacksand t3 update`).
