# Privacy

> **Applies to:** the T3 Code (blacksand) app and its servers, macOS and Linux.

This page lists what blacksand-t3 removes, what still leaves the machine and why, how
each part is enforced, and how you can check it yourself.

## What is removed

The [strip rules](../updates/upstream-rules.md) remove these from every build:

| Removed | Rules (in `tooling/blacksand-t3/lib/rules.mjs`) |
|---|---|
| PostHog analytics and OTLP export | `server/analytics-noop-layer`, `server/analytics-defaults` |
| T3 Connect, Clerk, the relay and its browser-side tracing (Axiom) | `server/cloud-public-config-off`, `server/cloud-reconcile-off`, `server/connect-reachability-off`, `server/relay-awareness-off`, `web/build-defines-empty`, `server/build-defines-empty` |
| the model-manifest and LiteLLM pricing fetches | `server/model-manifest-bundled-only`, `server/litellm-rates-off` |
| the UI's 5-minute npm poll for new `t3` releases, and the server-side lookup that replaced it | `web/no-npm-release-poll`, `server/no-npm-release-lookup` |
| Google favicon lookups | `shared/no-google-favicons` |
| the GitHub star check (asking GitHub, with the server's account token, whether that account starred upstream, then asking for a star) | `web/no-github-star-check` |
| the Electron auto-updater, and upstream's stock app and server downloads | `desktop/updater-*`, `desktop/no-publish-feed`, `server/no-stock-runtime*`, `ssh/runner-installed-blacksand-only` |
| upstream's background service (`t3 up`, `t3 status`); a stock service's hidden launcher refuses to start | `server/no-t3-up*`, `server/no-stock-service-launcher`, `server/no-stock-service-install` |
| text that sends you to stock T3 (`npx t3 …`, t3.codes downloads, upstream's release pages) | the `web/no-stock-*`, `client/no-stock-*`, `desktop/no-stock-*` and `server/no-stock-commands-*` rules replace every command and link the app runs, copies or opens; `stock/own-t3` rewrites plain commands in guidance prose; `stock/no-stock-guidance` fails the build on any left |
| tracing headers (`b3`, `traceparent`, `tracestate`) on outgoing requests | `server/no-trace-headers`, `desktop/no-trace-headers` |
| dictation: speech models downloaded from Hugging Face and run in native code, audio sent to OpenAI, xAI or OpenRouter, Settings → Voice and the microphone buttons. The packaged app has none of its native packages, and the Mac app no Apple Speech helper | the `speech/*` rules; `speech/none-left` fails the build on any left, and the build refuses a staged install holding `transcribe-cpp`, `koffi` or their native packages |
| reading your Codex and Claude sign-in files (`~/.codex/auth.json`, `~/.claude.json`) at startup to hash their account ids for analytics. Upstream removed that reader in 0.1.14; analytics code that reads a provider's sign-in file again fails the build | `server/analytics-owner-read-off`, `server/analytics-owner-read-none-left` |
| Antigravity's limits: reading its Google sign-in (token files or the OS keyring), refreshing it at Google's OAuth service and asking Google's internal quota API (cloudcode-pa, daily-cloudcode-pa), from T3 itself or through a CLIProxyAPI hub's Antigravity accounts. Upstream removed them in 0.1.14 (#43026); Antigravity shows no limits, and its sign-in and sessions are unchanged. Server code that calls that API or reads that sign-in again fails the build, and no Google host for it is listed, so one coming back stops the update too | `provider/antigravity-limits-none-left` |
| Grok's limits: reading Grok's subscription sign-in (`GROK_AUTH`, or `auth.json` in `GROK_HOME` or `~/.grok`) and sending its token to xAI's billing proxy for Grok's own CLI (cli-chat-proxy.grok.com). Grok's limits read "unsupported", whether or not its usage access is allowed; its sessions and status checks are unchanged | `provider/grok-limits-off`, `provider/grok-limits-off-driver` |
| A CLIProxyAPI hub's vendor accounts: asking the hub to call each vendor's own internal usage API with an account's sign-in token, as that vendor's client (Anthropic's `/api/oauth/usage` as Claude Code, xAI's CLI billing proxy as the Grok CLI, ChatGPT's `backend-api/wham` usage and reset credits as Codex Desktop, Google's quota API as Antigravity). The hub's Claude, Codex, xAI and Antigravity accounts aren't read, and no Codex reset credit is claimed through it | `usage/hub-vendor-accounts-off` |
| Claude's limit resets: off macOS, reading Claude Code's login token from `.credentials.json` and asking an undocumented Anthropic endpoint, as Claude Code, which resets the account has. No reset can be claimed from T3; Claude's other limits are unchanged | `provider/claude-reset-credits-off` |
| source control discovery asking a forge who your account is: api.cursor.com for a signed-in `origin` CLI, source.tanstack.com for a saved TanStack Source token or `SRC_TOKEN`, and the `src` CLI's own check of every login (`src auth status`). Their requests go out only for an operation on a repository there | `source-control/origin-discovery-offline`, `source-control/offline-tanstack-discovery` (and `-none-left`, which fails the build on a check left) |

The app also gets its own name, bundle ID and data directory (`~/.blacksand/t3`). The
welcome screen and **Settings → About** say it collects no usage data.

Outbound requests carry no tracing headers. By default, Effect, the library T3 is
built on, adds `b3` and `traceparent` to every HTTP request. They hold random IDs, not
account data, but they're no use outside the app. The server and the desktop app
turn them off once, for every request they make. Tracing inside the app is
unchanged.

## The agent CLIs

The boot environment (`tooling/blacksand-t3/lib/files/boot-env.ts`, rule `desktop/boot-env`)
runs first in the app. It does three things:

- It switches T3's telemetry off a second time.
- It switches off the agent CLIs' own analytics and crash reporting where a switch
  exists. That covers Claude Code (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`), Grok,
  Pi, Muse, and Bun's crash reporter, which OpenCode uses. Codex takes only launch
  flags, so rule `provider/codex-analytics-off` adds them to every Codex launch.
  Claude Code's switch also stops it asking Anthropic for the plan's limits when the
  app checks them. **Usage → Limits** shows Claude's limits once a turn reports them.
- On Linux and Windows, it turns off Electron's spellchecker, which would otherwise
  download dictionaries from Google.

A server started without the desktop app (on an SSH host) gets the same switches
(rule `server/headless-telemetry-env`).

## What the app can reach

**Content-Security-Policy.** The UI can talk only to loopback. Remote images, CDN
icons and anything else upstream adds to the page fail to load, and the UI shows the
fallbacks it already has. The page itself, the server's static responses and the
desktop's app protocol all apply one policy, `tooling/blacksand-t3/lib/files/blacksandCsp.ts`.
Files the server serves from your projects get the same policy. Agent-written HTML,
MCP apps, SVGs and downloads keep upstream's sandbox policy and also get a second
policy with the same loopback-only reach. Their inline scripts still run, but they
can't load anything from outside, such as a CDN or an external API. Inline PDFs get no
policy, because Chrome's PDF viewer breaks under one.

### WebRTC

A CSP doesn't cover WebRTC, so the boot environment closes that route too.

- Every web contents in the app may send WebRTC over UDP only through a proxy
  (`disable_non_proxied_udp`). Chromium never proxies UDP, so no web contents sends
  WebRTC over UDP.
- The app's own session goes through a proxy that refuses every connection. That
  session covers the app's windows and the requests the desktop process makes through
  Electron's network stack. The proxy listens on a loopback port the app holds itself,
  so nothing else can answer there. WebRTC's TCP path follows the proxy setting.
  Loopback traffic never goes through a proxy, so the app's windows still reach the
  local server and forwarded SSH ports, and reach nothing else. If the app can't set
  the proxy, it quits.
- The preview browser has sessions of its own. It loses WebRTC over UDP, but keeps
  everything else, TCP WebRTC included. Copy Image on a preview-browser page fetches
  the image again through that page's own session (rule
  `desktop/context-menu-image-session`).
- EAS Simulator, Expo's cloud simulator service, streams over WebRTC. For it, the top
  frame of the app's own page, and no other frame, may open one hidden window that
  belongs to the app (rules `desktop/webrtc-window*`). That window keeps Chromium's
  default WebRTC policy. It stays on `about:blank`, opens nothing, and closes with the
  page that opened it. The device viewer makes its peer connections in that window,
  directly to Expo's cloud over UDP. Anything else that asks for that window, such as
  an agent's preview or an MCP app, gets an ordinary blocked window. The hidden
  window's TCP traffic still goes to the refusing proxy, so TURN over TCP or TLS isn't
  available.
- Local and SSH simulators and emulators don't use WebRTC. Their video and input go
  over HTTP and WebSocket through T3's own server connection
  ([devices](../devices/overview.md)).

## What still leaves the machine, and why

| What | Where to | Why, and how to stop it |
|---|---|---|
| Agent CLI traffic | each provider's API | the agents' job. What they reach is up to their sandboxes or yours. Cursor's SDK runs inside T3's server and reports usage events to Cursor's API, the host it needs for everything else. Antigravity's telemetry is controlled only by your Google account's settings |
| Provider CLI version checks | nowhere | none since the provider lane: the version a provider updates to is the one `pin.json` pins, which every build carries, so the server asks no registry or channel. **Settings → Maintenance → Provider update checks** only compares the installed version with the pin ([provider updates](../updates/provider-updates.md#no-version-checks)) |
| Provider usage limits | OpenAI for Codex, Meta for Muse, OpenCode for OpenCode | so **Usage → Limits** shows what's left before a turn. Codex's, Muse's and OpenCode's status checks read the account's allowance, every 5 minutes by default. Codex's comes from Codex itself. Muse's runs `muse usage --json` (Muse 1.4.13 and later), which asks Meta with Muse's own login and sends no prompt; OpenCode's asks its server, or OpenCode's Go usage API with your Go API key. Both wait for that agent's usage access (below). Claude's check doesn't ask (above); Grok's and Antigravity's limits aren't read (removed, above). Turning a provider off in Settings stops its checks |
| Provider CLI updates | registry.npmjs.org, and whatever download hosts each vendor's own updater uses | the automatic updates install exactly the version `pin.json` pins, forward only, while none of its sessions is open. Update to latest runs the vendor's own update only when you press it. Automatic updates are on by default; **Settings → Maintenance → Automatic provider updates** turns them off ([provider updates](../updates/provider-updates.md)) |
| Managed provider installs | Antigravity: Google's release manifest (Cloud Run) and storage.googleapis.com; Codex: GitHub | only when you press Install, Update or Reinstall in a provider's setup. Antigravity installs Google's newest release, checked against the manifest's SHA-512; Codex installs the release its source pins. Opening the setup looks nothing up (rule `provider/managed-install-on-demand`) |
| Issue trackers | Linear (api.linear.app); Jira (the `<site>.atlassian.net` you enter); Azure DevOps through your `az` CLI | only once you save a Linear API key or a Jira API token in Settings, or sign in to `az` for a repository on Azure DevOps |
| GitHub images in chat | github.com | the server fetches them so they render. Other remote images don't render |
| Updates | github.com (this repository, upstream), registry.npmjs.org, Electron's and native packages' prebuilt binaries, raw.githubusercontent.com (LiteLLM's pricing table, pinned to a commit), api.osv.dev, api.github.com, releases.electronjs.org, nodejs.org | building and checking a release. Only update checks you start, and the scheduled updater, touch the network ([how updates arrive](../updates/how-updates-arrive.md)) |
| Device tools | registry.npmjs.org, and one prebuilt WebRTC library from GitHub | installing the device hub, only when you turn device support on ([device tools](../building/device-tools.md)) |
| EAS Simulator video | Expo's cloud, over UDP | only if you use EAS Simulator |
| The preview browser | whatever you open in it | it's a browser |
| The stock phone app | upstream's telemetry | only if you pair a phone ([phone](../remote-access/phone.md)) |

## Other agents' data on this machine

Since 0.1.14 T3 asks before it reads another agent's own files: its session history (for
**Usage**), and the sign-in files a limits check needs. Each agent instance has its own
answer, given in **Usage**, on the welcome page, or with **Settings → Providers → Usage
access**; an instance nobody answered for is read as not allowed. Without it:

- Usage has no history for that agent, and the welcome page finds no projects in it until
  you ask.
- OpenCode's limits ask for access instead: nothing reads its Go key, and its server isn't
  asked for the account's allowance (rule `provider/opencode-limits-usage-access`).
- Muse's `muse usage --json` doesn't run (rule `provider/muse-usage-limits-driver`); a
  session's own readings still show. Allowing it says so: Muse's session history, and Muse's
  allowance from Meta (rules `client/privacy-text-usage-access-label`,
  `usage/privacy-text-usage-access-reads`).
- Claude's status check doesn't read the organization id in `~/.claude.json`
  (`oauthAccount.organizationUuid`), which names the account's workspace.

Two reads don't wait for it:

- **Claude's synced plugins.** Listing Claude's skills reads `~/.claude.json`'s
  `oauthAccount` (the organization and account ids) to find the folder Claude syncs your
  claude.ai plugins into (`plugins/synced/<org>_<account>/manifest.json`), and reads that
  manifest. Nothing is sent.
- **The agents' settings and versions**, which discovery and the status checks read to
  run them.

Claude's reset credits stay removed with access or without it (above). Turning on agent
feedback (**Settings**, upstream's reports of T3 problems) stores each report on this
machine; it's never sent, since it goes out through the analytics this build removes.

## Trade-offs

- **Remote environments connect over SSH only.** T3 Connect is gone, along with relay
  and mobile pairing through T3's servers. The phone can pair directly with a host
  over Tailscale instead, without push notifications.
- **Remote images in chat don't render, except GitHub's.** Link favicons show a
  generic icon.
- **Agent previews can't load outside resources.** Agent-written HTML and MCP apps get
  the loopback-only CSP too.
- **The model list is the one bundled in each build.** Pinned rebuilds keep it at most
  as current as the pin.
- **Cost estimates keep working.** `update` downloads LiteLLM's pricing table, pinned
  to a commit, and seeds the app's cache. On a Mac with agent accounts, it also
  publishes the table in `/Users/Shared/blacksand` for them. The app never fetches it.
- **Updates take a few minutes.** Each one is a local build, not a download.

## How it's enforced

Every build, on every machine, runs these before installing
([build pipeline](../building/pipeline.md)):

1. **The host scan.** After the strip rules, the scan checks URL literals in selected
   upstream app source against `tooling/blacksand-t3/lib/known-hosts.txt`, excluding
   reserved names and loopback. An unlisted host stops the update. Calls to listed hosts,
   runtime-assembled names and files outside the scan can escape it
   ([limits](../building/pipeline.md#limits)).
2. **Strict strip rules.** A privacy rule that no longer matches stops the update.
3. **The forbidden-endpoint scan.** It scans the build output and the packaged app.
4. **The network tripwire smoke test.** The built server must make zero non-loopback
   connections, DNS lookups or UDP sends in its first 20 seconds.

These tests cover the enforcement:

- `tooling/blacksand-t3/test/strip-rules.test.mjs`
- `tooling/blacksand-t3/test/build-strip-engine.test.mjs`
- `tooling/blacksand-t3/test/app-no-speech.test.mjs`
- `tooling/blacksand-t3/test/build-tripwire.test.mjs`
- `tooling/blacksand-t3/test/build-tripwire-exec.test.mjs`
- `tooling/blacksand-t3/test/app-webrtc.test.mjs`
- `tooling/blacksand-t3/test/app-stock-guidance.test.mjs`
- `tooling/blacksand-t3/test/privacy-text.test.mjs`
- `tooling/blacksand-t3/test/no-trace-headers.test.mjs`
- `tooling/blacksand-t3/test/stripped/blacksand*Csp.test.ts` and `blacksandTraceHeaders.test.ts`,
  which run inside the stripped checkout

## Check it yourself

- **Run the rules against a release.** `blacksand t3 check` applies them to the pinned
  release without building. `blacksand t3 check --build` also builds, scans and runs
  the smoke test, without installing.
- **Run the smoke test on your last build.** Use `blacksand t3 smoke`.
- **Watch the running app.** Use a per-process firewall or monitor (Little Snitch,
  LuLu, or `nettop -p <pid>` on macOS; `ss -tpn` on Linux). Then compare what the app
  and its servers connect to with the table above. Expect your providers, plus
  whatever you opened in the preview browser.
- **Read the rules.** Each rule in `tooling/blacksand-t3/lib/rules.mjs` has an id, the anchor
  it must match, and a `why`. `tooling/blacksand-t3/lib/known-hosts.txt` says why each listed
  host is fine.

## Limits

- **blacksand-t3 doesn't enforce network limits at runtime.** Every update checks T3's
  own code for calls home, within the limits of the
  [smoke test](../building/pipeline.md#limits).
  The agent CLIs talk to their providers directly. Sandbox the agents with your own
  tooling ([threat model](threat-model.md#non-goals)).
- **Electron timing.** The app sets its refusing proxy asynchronously at startup.
  Measured, it takes effect 27 to 32 ms after Electron is ready, long before an agent's
  preview or an MCP app can load. Nobody has measured whether such a frame's
  `<link rel=dns-prefetch>` makes Chromium resolve a name locally. A CSP doesn't cover
  it.
- **EAS Simulator video needs UDP.** On a network that blocks UDP, EAS devices show no
  video. Allowing TCP would mean letting the whole session, untrusted frames included,
  reach those relays.
