# blacksand-t3

blacksand-t3 builds [T3 Code](https://github.com/pingdotgg/t3code) from upstream
source, with its telemetry, stock auto-updater, cloud sync, and other calls home removed.
Each machine selects a release under the signed policy in `pin.json`, then builds it
locally in an isolated build account.

Coding agents can also run in separate macOS accounts on an always-on host. The
desktop app reaches them over SSH.

## What it protects against

- Every build removes T3 Code's usage reporting, OpenTelemetry export, T3 Connect/Clerk
  cloud services, native speech runtime, and stock auto-updater.
- [Continuous npm protection](docs/updates/how-updates-arrive.md#continuous-npm-protection)
  checks installed and staged versions against advisories and signed revocations.
  New dependency versions wait 24 hours, or 72 hours for new names. The updater
  checks the local clock against npm, verifies registry integrity and holds
  publishing identity changes for review. Artifact scanning and the packaged
  network tripwire still run on every build.
- A machine takes repository changes only when every commit along `main`'s `--first-parent`
  chain carries an SSH signature from a hardware key in `.allowed_signers`
  (`blacksand-maintainer` or `blacksand-recovery`). PR branches may be signed with a
  day-to-day key and merged locally via a hardware-signed `--no-ff` merge commit.
- Each machine builds from source: the upstream commit `pin.json` pins, upstream's
  lockfile, and pnpm and (on Linux) rustup pinned by digest. Node is checked against a
  security floor rather than pinned. A signed commit says what source is built; it doesn't
  make the resulting binaries byte-for-byte reproducible.
- Upstream's `pnpm install` and build scripts run inside an unprivileged build account
  (`_blacksand-build`).
- On a host, agents run in standard accounts. Each account logs in over SSH with one key.

It doesn't protect against:

- what the agents reach on the network;
- flaws in upstream's code, which it doesn't audit;
- a machine whose admin account is compromised.

The [threat model](docs/security/threat-model.md) has the full picture.

## What it removes, and what still connects out

Removed from every build:

- PostHog analytics, OpenTelemetry export, and `b3`/`traceparent` trace propagation headers
- T3 Connect, Clerk sign-in, and cloud relay
- the model-manifest and LiteLLM runtime fetches (pricing is refreshed off-path after activation)
- checks for new `t3` releases on npm, Google favicon lookups, and the GitHub star check
- the Electron auto-updater and downloads of upstream's prebuilt app and server
  (each update is a local rebuild instead)
- upstream's background service (`t3 up`), Tailscale Serve mutations from the app, and
  silent provider CLI auto-updaters
- native speech synthesis/transcription packages and server endpoints

What still connects out:

- the agent CLIs, to their own providers
- the server, when it fetches GitHub images for a chat
- updates and builds: GitHub, the npm registry, and Electron's prebuilt runtime
- the pages you open in the preview browser

The [privacy page](docs/security/privacy.md) says how each of these is enforced, and
how to check it yourself.

## Upgrading to a new upstream nightly (on demand)

From your clone:

```sh
./blacksand t3 upgrade                  # newest upstream nightly (24 h age gate + build + scan + tripwire + install + pin.json)
./blacksand t3 upgrade --no-install     # verify and update pin.json without installing/signing locally
./blacksand t3 upgrade --ref <tag>      # target a specific canonical upstream tag
```

Then review `git diff tooling/blacksand-t3/pin.json` and land the change on `main` signed
with your hardware key (`scripts/land-pr.ts` or `scripts/push-main.ts`).

## Platforms and roles

| Role | `install.sh` | macOS | Linux |
|---|---|---|---|
| Desktop: the app you work in | `--role ui` (default) | Yes | Yes (x64 and arm64; Arch/Omarchy, Ubuntu/Debian, Fedora/RHEL) |
| Always-on host: agent accounts reached over SSH | `--role host` | Yes | Not yet |
| Desktop with a standby agent account | `--role both` | Yes | Not yet |

[Roles and platforms](docs/getting-started/roles.md) explains each role, and lists
what Linux would need for the others.

## Quick start

Check the [prerequisites](docs/getting-started/prerequisites.md) first. Git must be
2.55.0 or later before you clone. Then clone with the block in
[cloning](docs/install/clone.md#put-it-at-the-commit-you-trust), not a plain `git clone`: it
checks out nothing until your system's `git` and `ssh-keygen` have checked the history
against the first commit, keys and checkpoint published at
[verify.blacksand.run](https://verify.blacksand.run/).
Then run `tooling/blacksand-t3/install.sh`. For a desktop plus an always-on host, follow
[the worked example](docs/getting-started/example-desktop-and-host.md).

## If the app won't start

The app's startup error links here.

- **Go back one build:** `blacksand t3 rollback`.
- **Rebuild the release you're on:** quit the app, then run
  `blacksand t3 update --force`.
- The last update's log is `tooling/blacksand-t3/state/blacksand-t3.log` in your clone.

[Troubleshooting](docs/troubleshooting.md) covers more cases.

## Documentation

Start with the [documentation map](docs/README.md). To report a vulnerability, see
[SECURITY.md](../../SECURITY.md). To contribute, see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## License

MIT ([LICENSE](../../LICENSE)). T3 Code is MIT-licensed by T3 Tools Inc.
([NOTICE](../../NOTICE)).
