# blacksand-t3

blacksand-t3 builds [T3 Code](https://github.com/pingdotgg/t3code) from upstream
source, with its telemetry, stock auto-updater and other calls home removed. Each
machine checks the release this repository pins, then builds it itself.

Coding agents can also run in separate macOS accounts on an always-on host. The
desktop app reaches them over SSH.

## What it protects against

- Every build removes T3 Code's usage reporting and its calls to T3's services.
- A new third-party dependency version waits 24 hours before a build uses it. A vetted
  security fix can skip the wait. A version that looks unlike the ones before it (a new
  publisher, provenance dropped, a new install script) waits for the maintainer's approval.
- A machine takes repository changes only when a key in `.allowed_signers` signed them: the
  maintainer's hardware-backed key, or the recovery key kept offline.
- Pins move by commits the maintainer signs. An evaluator key, if one is ever listed, can
  sign one kind of change: moving a pin forward. Every machine checks each of those moves
  again.
- Each machine builds from source: the upstream commit `pin.json` pins, upstream's
  lockfile, and pnpm and (on Linux) rustup pinned by digest. Node is checked against a
  security floor rather than pinned, and the Linux fallback downloads the newest Node 24
  release from nodejs.org's moving `latest-v24.x` folder, checked only against the
  `SHASUMS256.txt` beside it. A signed commit says what source is built; it doesn't
  make the resulting binaries byte-for-byte reproducible.
- Upstream's build scripts run in an unprivileged account.
- On a host, agents run in standard accounts. Each account logs in over SSH with one
  key.

It doesn't protect against:

- what the agents reach on the network;
- flaws in upstream's code, which it doesn't audit;
- a machine whose admin account is compromised.

The [threat model](docs/security/threat-model.md) has the full picture.

## What it removes, and what still connects out

Removed from every build:

- PostHog analytics and OpenTelemetry export
- T3 Connect, its Clerk sign-in and its relay
- the model-manifest and LiteLLM pricing fetches
- checks for new `t3` releases on npm, Google favicon lookups, and the GitHub star check
- the Electron auto-updater and downloads of upstream's prebuilt app and server
  (each update is a local rebuild instead)
- upstream's background service (`t3 up`), and text that sends you to stock T3

What still connects out:

- the agent CLIs, to their own providers
- provider CLI updates: blacksand-t3 installs exactly the version `pin.json` pins for
  each provider by itself, from the vendor's usual download hosts (turn this off in
  **Settings → Maintenance → Automatic provider updates**), and runs the vendor's own
  update when you press **Update to latest**. No server asks a registry which version
  to take: the pin decides ([provider updates](docs/updates/provider-updates.md))
- the server, when it fetches GitHub images for a chat
- updates: GitHub, the npm registry, Electron's prebuilt runtime, and the advisory
  and release-list services the checks read
- device tools, when you turn device support on; EAS Simulator video (Expo's cloud),
  if you use it; and the pages you open in the preview browser

The [privacy page](docs/security/privacy.md) says how each of these is enforced, and
how to check it yourself.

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
