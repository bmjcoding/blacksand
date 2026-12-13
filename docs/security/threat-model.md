# Threat model

> **Applies to:** the `blacksand` command and the Kubernetes environment.
> blacksand-t3 has its own [threat model](../../tooling/blacksand-t3/docs/security/threat-model.md).

This page says what Blacksand protects today, from whom, which code enforces each
control, and which test checks it. It describes only what's built. It also lists what
Blacksand doesn't protect against.

## What it protects

1. **The machine that runs the agents.** That's its kernel, its files, and the keys and
   credentials of the person who runs Blacksand.
2. **Credentials.** The owner's CLI subscription logins, the Anthropic credit key, MCP, hook and delegation bearers, and cloud
   credentials. They stay in the gateway or outside the cluster; a sandbox holds only its own random run key.
3. **Everything on the network the agent wasn't granted.** That includes cluster DNS,
   the node, other Pods and Services, and private addresses.
4. **The results of a run.** The patch, the files a command produced, and the run
   record.
5. **Knowing what code you run.** A new clone is checked against the first commit and keys
   published at [verify.blacksand.run](https://verify.blacksand.run/) before it runs, and
   `blacksand verify` says whether it's code a listed key signed.

## Who it defends against

| Adversary | Starting position |
|---|---|
| A hostile or hijacked agent | runs any code inside its sandbox, with full access there. A prompt injection in something it reads counts as this. |
| A hostile repository or input | the task's repository, including its `.git`, or a command's input files |
| Someone with write access to the GitHub repository | can push commits, but doesn't hold the maintainer's or the recovery signing key |
| Someone who publishes a lookalike repository | can sign a whole history with keys of their own |

Blacksand assumes a prompt injection can succeed. Its controls limit what the agent can
reach and keep afterwards, whatever the agent was told to do.

## Controls

Kubernetes source paths are relative to `substrates/kubernetes/`, and its test files
are in `substrates/kubernetes/test/`. Gateway paths are written `gateway/src/…` and
`gateway/test/…`, relative to `services/`. Paths that start with `src/trust/` or
`tooling/` are relative to the repository root.

| Threat | Control | Enforced in | Checked by |
|---|---|---|---|
| The agent reaches a host it wasn't granted | Three layers: the node's egress floor, a default-drop nftables rule set; NetworkPolicy, which lets a sandbox reach only the gateway's data and CONNECT ports; and the gateway. A CONNECT tunnel needs the run key, an exact canonical host and port granted by both the token and the issuer's ceiling, and a resolved address the rules allow; provider, token, scanner, gateway and management destinations are never tunnel targets. Every name is resolved once and every answer checked before the gateway dials the checked address. | `src/node.ts`, `src/manifests.ts`, `gateway/src/connect.ts`, `gateway/src/transport.ts`, `gateway/src/policy.ts` | `manifests.test.ts`, `gateway/test/connect.test.ts`, `gateway/test/transport.test.ts`, `gateway/test/policy.test.ts`, `gateway-cluster.deep.test.ts` |
| The agent reads a credential | No login, key or bearer is mounted in the sandbox, by volume or environment. The sandbox holds a 32-byte random run key; the gateway holds the owner's approved grants in private `0600` files and adds the right one to each request it allows. | `src/manifests.ts`, `src/agents.ts`, `gateway/src/grants.ts`, `gateway/src/native.ts` | `full-access.test.ts`, `gateway/test/grants.test.ts`, `gateway/test/native.test.ts`, `gateway/test/server.test.ts` |
| The agent sends a login somewhere else | Each operation's upstream URL is pinned in the owner-signed policy, whatever the request named. Only the route's listed headers pass; each header the gateway adds is listed with its source and reason. Keys in another provider's known format are refused at import. Every reply is guarded against every secret the attempt holds, in each routine spelling, before any byte is released. | `gateway/src/policy.ts`, `gateway/src/wire.ts`, `gateway/src/guard.ts`, `gateway/src/grants.ts` | `gateway/test/policy.test.ts`, `gateway/test/wire.test.ts`, `gateway/test/guard-property.test.ts` |
| The agent uses the vendor to act for it | The gateway parses each body strictly (duplicate keys refused), checks it field by field and forwards only the object it checked. It refuses provider-run tools, web and file search, MCP servers, remote files and URLs, background work, stored state and missing `store:false`. | `gateway/src/wire.ts`, `gateway/src/json.ts` | `gateway/test/wire.test.ts`, `gateway/test/json-property.test.ts` |
| The agent runs up cost or holds connections | Per-run ceilings from the issuer and token: calls, model calls, usage reads, intranet calls, input bytes, output tokens, a per-call output cap, tunnels and their bytes and life, and connection and in-flight bounds. Calls are charged before the body is read, from durable blocks, so a restart never refunds. | `gateway/src/runs.ts`, `gateway/src/server.ts` | `gateway/test/runs.test.ts`, `gateway/test/load.deep.test.ts` |
| A stolen run key outlives its run | The run key works only while the run is admitted: its issuer's signed token is renewed at least every 10 minutes and is cut by DELETE, the absolute deadline, a kill, or a lapse in renewal. The deadline is part of the run ID. | `gateway/src/runs.ts`, `gateway/src/ed25519-jwt.ts` | `gateway/test/runs.test.ts`, `gateway/test/jwt.test.ts` |
| A read of untrusted tool output steers later actions | A tool marked `outputTrust: untrusted` taints the session durably before any output is released; tools marked `whenTainted`/`whenFlagged: deny` are refused afterwards. Guard hooks can only flag or block. Taint and flags are never cleared: a fresh context gets a new session. | `gateway/src/mcp.ts`, `gateway/src/hooks.ts`, `gateway/src/journal.ts` | `gateway/test/mcp.test.ts`, `gateway/test/hooks.test.ts` |
| A record or kill is lost | Every call's accept and end, every admission, kill and credential change is one fsynced, hash-chained record line; a line that cannot be written refuses the call. Kills, taint and flags are one atomically replaced journal, never pruned. | `gateway/src/records.ts`, `gateway/src/journal.ts`, `gateway/src/atomic.ts` | `gateway/test/records-faults.test.ts`, `gateway/test/journal.test.ts` |
| The agent attacks the host kernel or escalates | gVisor; non-root containers with every capability dropped and no privilege escalation; no service-account token, hostPath volume, or host network, PID or IPC namespace | `src/manifests.ts` | `manifests.test.ts`, `full-access.test.ts` |
| One run reads another run's state | Each run gets a new Sandbox and Pod, with empty volumes. The shared gateway keys every admission, budget, record and receipt by issuer and run, and a receipt holds only that run's lines | `src/manifests.ts`, `src/run.ts`, `gateway/src/runs.ts` | `journey.deep.test.ts`, `gateway/test/runs.test.ts`, `gateway-cluster.deep.test.ts` |
| The agent falsifies its patch | The patch is made outside the cluster, by a git the agent never touched, from the original base and an export of the workspace. Rewriting the sandbox's `.git` can't change the base. A new ignore rule can't hide a change to a file the base tracks. New files that match an ignore rule are left out of the patch. | `src/collect.ts` | `collect.test.ts` |
| A command's arguments run as shell code | The argv travels as data and runs through `exec`. No shell parses it. | `src/agents.ts`, `src/command.ts` | `command-run.test.ts` |
| A task launches twice after a crash | With a key, the runner claims the task in the receipts root on disk before it touches the cluster. A key claimed in that root never launches again. | `src/receipt.ts` | `receipt.test.ts` |
| A record claims more than happened | A record can't say "complete" without the evidence that earns it: the gateway's frozen receipt, its pages and their digest. The agent, gateway, tripwire and tools images must be pinned by digest. | `src/record.ts`, `src/gateway.ts` | `record.test.ts`, `run.test.ts` |
| A deployment or launch that isn't the verified release | The installer and the runner read one release manifest (`blacksand.gateway-release/1`: gateway image, policy digest, CA digest, each client's image, tools image and launch-profile digest) from a commit that passes signature verification, never from the working tree. Install stops before applying anything on a policy, CA or qualification-evidence mismatch; a run stops before its claim on any pin mismatch, and before the agent step if a resolved image differs | `src/release.ts`, `src/command.ts`, `src/run.ts` | `release.test.ts`, `install.test.ts`, `run.test.ts` |
| A lost runner leaves a sandbox running | Pod deadlines, the run's absolute deadline at the gateway, the Sandbox's shutdown time, and cleanup on the next `setup` or `run`. Cleanup deletes only objects it can tell are a run's, each by its UID. | `src/lifecycle.ts`, `src/run.ts` | `run.test.ts`, `journey.deep.test.ts` |
| A new clone isn't this repository's history | Before any of its code runs, system `git` and `ssh-keygen` check that the checkpoint's only first commit is the published genesis root, that the root's `.allowed_signers` is the published file, and that a key in it signed the root ([cloning](../../tooling/blacksand-t3/docs/install/clone.md#put-it-at-the-commit-you-trust)). The values are published at verify.blacksand.run, a site with its own login. | `tooling/blacksand-t3/docs/install/clone.md` | `tooling/blacksand-t3/test/clone-bootstrap.deep.test.mjs` |
| A bad commit reaches `main` | Every PR branch commit is signed with a day-to-day SSH key (never a hardware key in `.allowed_signers`) with a DCO trailer. Before landing on `main`, `blacksand merge` (`scripts/land-pr.ts`) and `scripts/push-main.ts` verify the single genesis root, every first-parent hardware signature, two-key custody, an evil-merge tree check (`git diff --exit-code <pr-head> HEAD`), the working tree, and a valid `pin.json`. `.githooks/pre-push` checks two-key custody, shell scripts, types, and fast tests locally; `.github/rulesets.json` restricts `main` pushes to the dedicated deploy key, keeps `main`'s history and tags immutable, and requires signed commits. There are no GitHub Actions workflows. | `scripts/land-pr.ts`, `scripts/verify-history.ts`, `scripts/push-main.ts`, `.githooks/pre-push`, `.github/rulesets.json` | `scripts/land-pr.deep.test.ts`, `scripts/verify-history.deep.test.ts`, `scripts/push-main.deep.test.ts`, `scripts/check-github.test.ts` |
| You run a clone that isn't signed code | When you run it, `blacksand verify` checks that the first commit and every later first-parent commit on `main` is signed by a key in its first parent's `.allowed_signers`. The first commit is checked against its own list. This check doesn't stop the CLI from running. blacksand-t3's updater has its own check before it builds. | `src/trust/history.ts`, `src/trust/check.ts` | `tooling/blacksand-t3/test/commit-trust.deep.test.mjs`, `src/trust/trust.test.ts` |
| Files on disk aren't the verified commit's | `blacksand verify` compares every tracked file with the commit, by bytes and executable mode, and flags extra files that aren't ignored. Ignored files are listed but not checked. | `src/trust/worktree.ts` | `src/trust/trust.test.ts` |
| Git settings or the environment change what the check reads | Git runs with none of the environment's settings, agents or prompts, and sees no replaced or grafted commits | `src/trust/git.ts` | `src/trust/trust.test.ts` |

## What it doesn't protect against

- **Data the agent sends where it's allowed to.** That covers an allowlisted host, and the
  prompt and context the model provider receives.
- **The vendors.** Each receives the owner's login and every request the policy lets through. Blacksand cannot see how a
  vendor bills a call; only the owner's qualification evidence (`services/gateway/QUALIFY.md`) can show that.
- **A compromised gateway.** It holds every login of the installation. Local deletion of a grant revokes nothing at the
  vendor: revoke there first ([gateway README](../../services/gateway/README.md#suspected-compromise)).
- **A stolen run key or a sandbox that imitates its CLI.** The key spends what remains of its run's grant until the run
  ends or is killed. A pinned client image cannot prove which process in the sandbox sent each request.
- **A gVisor or kernel escape.**
- **A compromised node, cluster admin, or runner machine.**
- **Anyone who can read the Sandbox.** It holds the run key, which works only for that
  run at the gateway, and only while the run is admitted.
- **The agent's own output.** The patch is what the agent wrote. Review it before you
  apply it.
- **A clone you didn't anchor.** `blacksand verify` trusts the clone's first commit,
  which names its own keys. Anchor the clone against the published values before you rely
  on the check ([cloning](../../tooling/blacksand-t3/docs/install/clone.md)); that step is
  done by hand, with your own tools. The standalone binary has no anchor at all, so its
  `verify` refuses.
- **The machine's applied state.** Nothing applies a configuration yet. `blacksand
  verify` reports its checks, then always ends "not verified" and exits 4.

## Limits of what's built

- The egress floor is qualified on one k3s node only. It uses node-local networking and
  k3s-specific configuration, and the node label it relies on is ordinary metadata that
  a cluster admin can set. An EKS profile (`substrates/kubernetes/eks/`) and service/intranet
  proxy paths exist in the tree, but multi-node clusters and EKS aren't supported until tested
  on a real cluster.
- Receipts prevent a second launch only within one receipts root. Keep that root on
  durable disk across retries. Separate roots, on one runner or several, don't
  coordinate.
- Long-lived agents aren't built.
- No vendor route is qualified. Every route ships `off` or `qualify` until the owner's §9 qualification run and a new
  signed policy commit; Muse and Antigravity may never qualify.
- The gateway's single-writer guarantee rests on the storage: `ReadWriteOncePod` on EKS, and the StatefulSet's one Pod
  identity on a single k3s node. Both need the overlap test on the real storage class.
- Tests on a local cluster are development evidence. Claims for EKS need their own
  tests on a real EKS cluster.

## Each component's own details

- blacksand-t3: [threat model](../../tooling/blacksand-t3/docs/security/threat-model.md)
- The Kubernetes environment:
  [what it protects against](../../substrates/kubernetes/README.md#what-it-protects-against)
- The agent gateway: [gateway README](../../services/gateway/README.md)
- CI on owned machines: [what it doesn't protect against](../ci/README.md#what-it-doesnt-protect-against)
