# substrate-k8s: coding agents in per-run Kubernetes sandboxes

`blacksand k8s run` runs one coding-agent task in a new, isolated Sandbox, then tears
the Sandbox down. You get:

- the patch;
- the agent's output;
- the run's own lines from the gateway's record stream, with the frozen receipt
  that proves they are whole;
- a run record (`blacksand.run/2`) that says what ran, where, and under which policy.

Every run goes through the installation's one **gateway** (`services/gateway`): a
single Node process that holds the owner's approved subscription grants and relays
the agent's native model calls, its CONNECT tunnels and its intranet calls. The
sandbox holds one random run key and nothing else secret.

The cluster needs:

- [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) v1beta1;
- gVisor;
- a NetworkPolicy controller that enforces policies;
- this component's egress floor on every node that runs sandboxes, a default-deny
  nftables rule set ([Setup](#setup));
- the gateway, installed once per cluster ([Install the gateway](#install-the-gateway)).

It runs on k3s locally, or on EKS ([below](#eks): built and tested against
stand-ins, not yet run on AWS).

[DESIGN.md](DESIGN.md) has the design and threat model for agents that act as their
user, how it answers prompt injection, and the designs for hosting interactive
remote agents and a remote iOS simulator.

The `command` adapter runs a fixed command instead of an agent and returns the files
it wrote. With a caller's `--key`, the output directory is a durable receipt, so one
key never launches twice.

## What a run is

```
runner (blacksand, outside the cluster)
  │ kubectl only: argv, manifests and the repository bundle on stdin, its own kubeconfig
  │ control plane: HTTPS to the gateway's control port (issuer bearer, Ed25519-signed run token)
  ▼
blacksand-egress namespace                         blacksand-runs namespace
  StatefulSet gateway (one Pod, proxy network)  ◄─  Sandbox s<id> (sandbox network, gVisor, UID 1000)
   - data, HTTPS 8080: native model routes,         ├ hostAliases: <gateway name> → the checked Pod IP
     POST /mcp, /intranet/<endpoint>/…              ├ init: tripwire (reports; stops the run if it gets out)
   - CONNECT, HTTPS proxy 3128: run key, grants     ├ /workspace, /tmp, /home/agent: empty, this run only
   - control (runner only), admin (127.0.0.1)       ├ /run/blacksand/inputs: prompt, steps, CA, read-only
   - ReadWriteOncePod volume: journal, grants,      └ /opt/agent-tools: agent binaries, read-only image
     hash-chained records
  │
  ▼                     node egress floor: the sandbox network reaches only TCP 3128/8080 on the gateway's range
vendor APIs · allowlisted hosts · intranet       NetworkPolicy: only the gateway's two ports; no DNS
```

1. **Preflight.** The runner deletes runs past their deadline (what a lost runner
   leaves behind): only objects it can tell are a run's (its Sandbox, inputs and the
   controller's Pod, by kind, name, role and owner), each by its UID. Anything else
   carrying a run label is reported and left alone, an older version's per-run proxy
   included. It checks that both RuntimeClasses require the egress floor and a node
   has it, that each namespace holds exactly the install's NetworkPolicies (they
   combine: another could widen what reaches the gateway or a sandbox), that the
   sandboxes' policy is the one for the gateway's ports, and that there is exactly one
   gateway Pod: Ready, its IPv4 address in the range the floor admits, running its
   pinned image.
2. **Bundle.** Outside the cluster, the runner makes a git bundle of the repository's
   HEAD (a URL is cloned bare, also outside). The sandbox never reaches the git host.
3. **Admission.** The runner signs a short-lived token (at most 600 s, never past the
   run's deadline) for the run's grants and `PUT`s it with the run key's SHA-256 to
   the gateway. The gateway checks the token against the issuer's keys and ceiling
   and answers with its loaded policy digest and image digest; either differing from
   the pins stops the run before any sandbox exists.
4. **Renewal.** One loop per run re-sends the full `PUT` every 240 s with a fresh
   token. A `401 run_unknown` (the gateway restarted and has no live authority) is
   answered at once with another full `PUT`. The clock is read before every `PUT`:
   none goes at or past the run's deadline. Each round also re-reads the gateway Pod:
   if its address changed, the sandbox can no longer reach it. A refusal, a moved
   gateway or the deadline ends the loop and cuts the run's work at once (its agent
   step is aborted, never left running without authority); the run is incomplete and
   never replayed, and close, receipt and teardown still run.
5. **Sandbox.** The sandbox gets the gateway's fixed name, mapped to the checked Pod IP
   with `hostAliases` (it has no DNS), the installation CA, and the run key. The
   floor applies from its first instruction; the tripwire tries cluster DNS once and
   stops the run if it gets through.
6. **Clone and agent.** The sandbox clones the bundle and runs `agent.sh` with the
   prompt on stdin. A command run clones nothing; its argv runs in `/workspace`.
7. **Freeze, export.** The runner kills every agent process, then exports the
   workspace's files as a tar without `.git`, hard links dereferenced.
8. **Close and receipt.** The runner stops renewal and `DELETE`s the run at the
   gateway, which closes its admission, drains its work and freezes its receipt. The
   runner reads every receipt page and checks it: the run's identity and pins, the
   count, the digest of the exact lines, strictly rising sequence numbers (gaps are
   other runs' lines), admission first and end last, and one end for every accepted
   attempt. The lines are the gateway's query projection, so a line carrying a private
   admission field (`keyHash`, `subject`, `payload`) is refused; `headAtEnd` is the
   raw global head, checked for form only. It keeps the lines as `gateway.jsonl`
   (`shasum -a 256` of it is the receipt's digest) and the receipt as
   `gateway-receipt.json`, outside the gateway. The record's `egress` summary sorts
   each ended attempt by the operation kind its accept line persists (`opKind`):
   `model_calls` holds inference only; tool, usage and side operations, and any
   accept without a known kind, are listed apart.
9. **Teardown.** Always, after a cancellation too, and never the gateway. If the
   runner is lost: the Pod's `activeDeadlineSeconds`, the gateway's own deadline on
   the run's admission, the Sandbox's `shutdownTime`, and the next `setup` or `run`.
10. **Patch and record.** Outside the cluster, a git the agent never touched makes the
    patch from the original base and the export (a command run's files are copied
    out with their digests instead). `record.json` is published last; missing,
    unknown or unverifiable evidence makes the run incomplete.

## Agents have full access inside the sandbox

The sandbox is the security boundary, so agents run without an inner sandbox or
approval prompts: Codex with `sandbox_mode = "danger-full-access"` and
`approval_policy = "never"`, Claude Code and Grok with
`--permission-mode bypassPermissions`. The record keeps each adapter's settings under
`agent.settings`. Codex's own sandbox (bubblewrap) needs user namespaces, which a
gVisor Pod doesn't grant; granting them would weaken the Pod.

What is switched off is the vendor-run side: provider web search and fetch (Claude
Code's `WebSearch` and `WebFetch`, Codex's `web_search`, Grok's backend search and web
fetch, Muse's web tools), updaters, telemetry, feedback and remote discovery. The
gateway refuses provider tools anyway.

Full access is safe only because every sandbox Pod is locked down: the gVisor
RuntimeClass, which schedules only onto floor nodes; non-root containers with
privilege escalation off and every capability dropped; no service-account token or
account, no hostPath, no host namespaces; no Secret by volume or environment.
`test/full-access.test.ts` checks both halves for every registered adapter.

| Adapter | Calls | Credential in the sandbox | Qualified |
|---|---|---|---|
| `claude` | `ANTHROPIC_BASE_URL=<base>/anthropic` | `CLAUDE_CODE_OAUTH_TOKEN` = run key, isolated `CLAUDE_CONFIG_DIR` | yes |
| `codex` | custom provider `<base>/openai/v1`, `wire_api = "responses"` | `env_key = "BLACKSAND_RUN_KEY"`, no `auth.json` | yes |
| `grok` | `GROK_MODELS_BASE_URL=<base>/grok/v1`, `api_backend = "responses"` | `GROK_AUTH_PROVIDER_COMMAND="printenv BLACKSAND_RUN_KEY"` | yes |
| `muse` | `endpoint_transport.base_url = <base>/meta/v1` | `bearer_command` printing the run key | no |
| `agy` | `CLOUD_CODE_URL`, `AICODE_ENDPOINT_URL`, `USER_INFO_OVERRIDE_URL` under `<base>/antigravity/` | placeholder token file holding the run key, expiring at the deadline | no |
| `fake`, `command` | the test agent; a fixed argv | the run key | yes |

`<base>` is `https://<gateway name>:<data port>`. Every client gets the installation
CA (`NODE_EXTRA_CA_CERTS`, a combined `SSL_CERT_FILE`, `AGY_CA_CERT`, git's proxy CA)
and `HTTPS_PROXY=https://run:<key>@<gateway name>:<connect port>`. The proxy URL names
the gateway rather than its IP, so the client verifies the gateway's certificate for
that name; `hostAliases` maps the name to the checked IP. Every setting above is a
candidate contract until the owner's qualification of that client passes (spec §9).
An adapter not yet proven compatible runs only with `--enable-unqualified`, and the
record says `agent.qualified: false`. Each adapter's launch profile (its env and files as a template, using the
placeholders in `services/gateway/src/qualify.ts` `PROFILE_VARS`, rendered by the same
`renderTemplate` the qualification capture uses) is hashed with the gateway's
`profileSha256` into `agent.profile_sha256` and the request digest. A run launches only
when that digest, and the client's image and tools image, are the ones the verified
release pins for the adapter, and the installer checks that each qualified route's
recorded profile is the release's, so qualification evidence is matched at launch.

## Setup

Once per node, as root on that node, save the setup script, read it, then run it:

```sh
./blacksand k8s node-setup > node-setup.sh
less node-setup.sh
sudo sh node-setup.sh
```

It gives sandbox and gateway Pods their own networks (containerd's per-runtime CNI
config), installs the nftables floor, makes k3s require it at boot, and labels the
node with the floor's digest. **Single-node only for now:** the label is ordinary node
metadata, and the floor uses node-local networking. On EKS the floor comes from each
node group's user data and the label is a protected `node-restriction.kubernetes.io/`
one ([EKS](#eks)).

Then, once per cluster, as an admin:

```sh
export BLACKSAND_KUBECTL='["kubectl","--context","lab"]'   # or a prefix that reaches the cluster
./blacksand k8s setup        # namespaces, RuntimeClasses, default-deny both ways; deletes expired runs;
                             # provisions the receipts root (--receipts DIR) on this runner
```

The agent binaries come from the tools image, built by `images/agent-tools.sh`:
Claude Code, Codex, Grok Build, Muse Code and agy at the versions the k3s testbed
proved, each from its vendor's own channel, pinned by checksum in one reproducible
layer; the image's labels name all five versions. Whoever reviews a change to a pin
checks it as the script's header says: a PGP or Sigstore signature for Claude Code
and Codex, the vendor's published hash only for the other three (they publish no
signature on those channels).

## Install the gateway

The gateway's signed policy, image, CA and qualification evidence come from the
verified release: a manifest committed in the owner-signed tree,

```json
{ "schema": "blacksand.gateway-release/1",
  "gatewayImage": "<registry>/blacksand/gateway@sha256:<digest>",
  "policySha256": "<hex>", "caSha256": "<hex of the installation CA file>",
  "clients": { "<agent>": { "image": "…@sha256:…", "toolsImage": "…@sha256:…", "profileSha256": "<hex>" } },
  "operations": { "<route id>": "<agent>" } }
```

`operations` maps each `on` operation a run launches (a route with a local path, or the
credit route a client's limit triggers) to the client it was qualified with. Owner reads
(usage routes with no local path) aren't in it: no client runs for them.

`--release` names that file. The installer and the runner read it from the commit its
clone's signed history verifies (`blacksand verify`'s check), never from the working
tree, so an edited, uncommitted or unsigned manifest is refused. Before anything is
applied the installer loads the policy file with the gateway's own strict loader
(`policyFromBytes`: its bytes hash to `policySha256`, strict JSON with no duplicate key,
every policy rule) for the release's gateway image (every `on` route qualified for that
image, its contract current), and checks that the TLS Secret's `ca.crt` hashes to
`caSha256`, that every `on` route's evidence file (its `qualified.artifact`, under
`--evidence DIR`) and contract pass the gateway's `checkEvidence`, that `operations`
maps exactly the `on` routes a run launches, each to the route's own client, whose
launch profile here is the one qualified, and that each owner read was qualified with
the empty profile. The Pod's ports are the policy's listeners: data, CONNECT and
control must each be TLS on `0.0.0.0` (the sandboxes and the runner reach the Pod's
address); admin stays on the policy's loopback or socket. An intranet endpoint naming a `caFile` is refused: this
installer mounts no intranet CA files yet. Create the TLS Secret first (`tls.crt` and `tls.key` for the installation's
fixed gateway name, issued once by the installation CA, and `ca.crt`), and, if the
policy configures MCP bearer auth or hooks, a token Secret with `mcp-token` and one
`hook-<id>` per hook. Then, on a **new** volume:

```sh
./blacksand k8s gateway-install --release <clone>/<path>/release.json --policy policy.json \
  --evidence <evidence root> --gateway-name <gateway name> \
  --storage-class <class> --storage <size> --tls-secret <secret> \
  --runner-cidr <runner CIDR> --resolver <IP> --public-port 443 --internal <CIDR>=<port> \
  --init
```

It chooses the state volume's mode from the cluster, before anything is applied:
`ReadWriteOncePod` when the storage class's provisioner is a CSI driver verified for it
(`RWOP_VERIFIED` in `src/command.ts`) and registered in the cluster, required on EKS;
or `ReadWriteOnce` on a k3s floor whose class is k3s's `rancher.io/local-path` and
whose cluster has exactly one node. Kubernetes publishes no per-driver access-mode
capability, so a driver is added to `RWOP_VERIFIED` only after
`test/gateway-cluster.deep.test.ts` (`BLACKSAND_K8S_CSI=1`) passes on its class. None
is yet, so EKS installs are refused. A failed lookup is reported as one, never as a
missing class or driver. Then it applies the state volume (its own claim, never a
template's, so deleting or scaling the StatefulSet keeps it), the policy ConfigMap
(exact bytes), and the NetworkPolicies, all from the policy's ports:

- `sandbox-egress`: sandboxes reach only the gateway's data and CONNECT ports, which
  must be the floor's pair; no DNS, no other Pod.
- `gateway-ingress`: sandboxes on those two ports, the runner's CIDR on the control
  port, nothing else. Admin binds loopback (or a socket) inside the Pod and is in no
  policy: the owner reaches it through `kubectl port-forward`, with RBAC for that alone.
  On a single-node k3s floor this rule restricts nothing: k3s's policy controller lets
  the node's own traffic into local Pods, so anything on the node's host network
  reaches every gateway port (the k3s run reached data's `/healthz` from the host). The
  runner CIDR narrows control only where the runner is off the node (EKS).
- `gateway-egress`: the resolvers on port 53, public addresses on the listed ports,
  the approved internal ranges on theirs. NetworkPolicy can't check host names; the
  gateway's own transport checks every destination against its signed list.

With `--init` it then runs the gateway's explicit offline initialization as a one-shot
Pod on the volume (`node src/main.ts init`, which refuses a non-empty directory),
waits for it, deletes it, and only then applies the StatefulSet and waits for it to be
Ready. A failed init stops the install before any gateway runs. Init is never an
initContainer: a lost volume must stop the gateway, not be silently made new. Run
without `--init` to update the policy or image on an existing volume.

The StatefulSet is one replica on the proxy RuntimeClass, as its own UID, with a
read-only root, no service-account token, every capability dropped, the policy and
keys mounted read-only, and exactly the gateway's environment inputs (the tokens by
reference to their Secret). Its `fsGroup` is applied to the volume only while the
volume's root doesn't match (`fsGroupChangePolicy: OnRootMismatch`): otherwise the
kubelet re-applies group access and setgid to every file at each mount, and the
gateway refuses its 0700 state directory. `kubectl apply` keeps what was added to the
StatefulSet by hand (an env var from `kubectl set env`, say), so re-installing doesn't
undo it; instead every run's preflight compares the live StatefulSet's container
(image, command, args, environment, and no other container) with what this installer
renders for the release, and stops on any difference, naming it but no value. Undo
the edit, or delete the StatefulSet and install again without `--init` (the state
volume stays). Its readiness probe, on loopback inside the Pod, completes a
TLS handshake with control (no request, so nothing is counted) and reads data's
`/healthz`, both verified for the gateway's name against the installation CA: ready on
200 with status `ok` or `degraded` (the low-space warning, still serving), not ready on
`unavailable` or any other reply. There is no Service:
sandboxes reach the checked Pod IP by name.

**One writer.** On a class whose driver enforces `ReadWriteOncePod` (required on EKS),
the cluster itself refuses a second Pod on the volume, even across a manual Pod
deletion. k3s's default local-path storage isn't CSI; there the claim is
`ReadWriteOnce` and the StatefulSet's one Pod identity on the single node is the fence.
local-path's volumes have reclaim policy `Delete`: deleting the claim deletes the
records with it. The StatefulSet's retention keeps the claim, not the volume behind a
deleted claim, so never delete `gateway-state` on k3s unless the records are to go.
`test/gateway-cluster.deep.test.ts` checks both, watching terminating Pods too, so a
replacement overlapping a Pod still shutting down fails it; a driver is trusted for
`ReadWriteOncePod` only after it passes there. Never force replacement on node loss
until the old writer is fenced.

## Running

Each run needs the runner's gateway settings, as flags or their environment
variables. None has a default:

| Flag | Variable | What |
|---|---|---|
| `--issuer`, `--issuer-prefix`, `--audience` | `BLACKSAND_ISSUER`, `BLACKSAND_ISSUER_PREFIX`, `BLACKSAND_AUDIENCE` | the runner's issuer at the gateway; every run and session ID starts with the prefix |
| `--signing-key-file` | `BLACKSAND_SIGNING_KEY_FILE` | the issuer's Ed25519 private key, runner-only (mode 600, refused otherwise) |
| `--control-bearer-file` | `BLACKSAND_CONTROL_BEARER_FILE` | the issuer's control bearer, runner-only (mode 600) |
| `--control` | `BLACKSAND_CONTROL` | `pod`: the gateway Pod's own address, as the runner checks it, on the control port, TLS verified for the gateway's name (below); or `unix:/PATH`: plain HTTP on a Unix socket, for this package's test double only (the real gateway's control sockets are TLS, and a host's runs go through the local signer, which verifies it) |
| `--trusted-roots` | `BLACKSAND_TRUSTED_ROOTS` | the installation CA: verifies the control endpoint for the gateway's name; given to every client |
| `--gateway-name` | `BLACKSAND_GATEWAY_NAME` | the installation's fixed gateway name |
| `--data-port`, `--connect-port`, `--control-port` | `BLACKSAND_DATA_PORT`, `BLACKSAND_CONNECT_PORT`, `BLACKSAND_CONTROL_PORT` | data and CONNECT must be the floor's 8080 and 3128; control outside both |
| `--release` | `BLACKSAND_RELEASE` | the verified release manifest (above): the gateway image and policy digest, checked at preflight and against the gateway's answers; the installation CA, which the trusted roots file must be; each requested operation's qualified client, which must be the run's agent; and that client's image, tools image and launch profile, which the run must match before its claim (only a run calling no operation the release maps, such as a command with no model grant, runs an unpinned image) |

**Reaching control.** There is no Service: the runner reads the one gateway Pod's
IPv4 at preflight, checks it (Ready, in the floor's range, its pinned image), and
dials that address on the control port, verifying the certificate for the fixed
gateway name against the installation CA. The address only says where to dial; the
certificate says who answered. A replaced Pod gets a new address, so a run that sees
the gateway move ends incomplete (its sandbox's hostAliases name the old one), and
its close and receipt go to the one Ready gateway Pod then, waited for while it
starts. A later run uses the new address at its own preflight; no setting changes.

- **k3s:** run the runner on the node. It reaches the Pod over the gateway's bridge;
  `--runner-cidr` is the node's own address there (`ip route get <Pod IP>` shows it as
  `src`), and on one node that rule restricts nothing anyway (above).
- **EKS:** the gateway's Pod has a VPC address in the egress subnet (VPC CNI). Run
  the runner inside the VPC, with `--runner-cidr` its own range; the network policy
  admits that range on the control port only, and whatever security groups the
  egress nodes carry must admit it there too.

```sh
./blacksand k8s run --repo ~/code/project --prompt-file task.md \
  --agent codex --operation <operation id> \
  --tools-image <registry>/agent-tools@sha256:<digest> \
  --allow registry.npmjs.org:443 --max-model-requests 200 \
  --out runs/task-1 --json
```

| Option | Meaning |
|---|---|
| `--agent fake\|claude\|codex\|grok\|muse\|agy\|command` | The adapter. `fake` is for tests: it edits a file, makes allowed and denied calls, and attacks the gateway and its own git. `command` runs `--argv` with `--input` files. |
| `--operation ID …` | The gateway policy's operation (route) IDs the run may call, beyond the ones the release maps to the run's agent (the runner grants those always, so a client's side calls come with its model call; the gateway narrows the grant to the issuer's ceiling). A run with a model needs at least one either way. |
| `--billing CLASS …` | `subscription:<provider>` or `credit:anthropic`; default the agent's own subscription. |
| `--model ID`, `--grant-model ID …` | The agent's model and any others the run may name. Defaults: `gpt-6.1-sol` for codex, `claude-sonnet-5-5` for claude; the others need one. |
| `--tool NAME …` | MCP tools the run may call through `POST /mcp`, by the policy's names. |
| `--allow HOST:PORT`, `--allow-private HOST:PORT` | Exact CONNECT destinations. No wildcards or IP literals. A private one only with `--allow-private`, and the gateway intersects every grant with the issuer's ceiling. |
| `--image`, `--tools-image`, `--tripwire-image` | Images pinned by digest. The agent and tripwire default to Node 24.22.2 images (Debian bookworm, which has git, and Alpine). |
| `--timeout SECONDS` | The agent's time limit, 1800 by default; everything in the run expires 300 s after it. |
| `--max-model-requests N` | A lower model-call limit in the token (1 to 100000); the issuer's ceiling otherwise. |
| `--intranet-token NAME=FILE` | The user's token for the gateway policy's endpoint NAME, read once (a process substitution works). |
| `--enable-unqualified` | Run an adapter the owner's qualification hasn't proven (`muse`, `agy`). |
| `--credit-fallback` | Ask for the gateway's internal credit fallback in the run's signed grant; off unless given. The gateway still uses it only where its signed policy enables it (owner qualification first). |
| `--key KEY`, `--receipts DIR`, `--replay-only` | See [Receipts](#receipts-one-launch-per-key). |

Exit code 0 means the run completed with all its evidence, the agent exited 0, and the
runner verified the cleanup. Anything else exits 4. Ctrl-C cancels the run; the close,
the receipt and teardown still run, and the record says `cancelled`.

## The command adapter

```sh
./blacksand k8s run --agent command \
  --argv '["python3","-I","inputs/refunds/attempt.py"]' \
  --input refunds/attempt.py=stage/refunds/attempt.py --input case.json=stage/case.json \
  --image <registry>/attempt-runtime@sha256:<digest> \
  --key attempt/case-7/repeat-2 --json
```

- **What runs.** The argv you give as one JSON list. No shell parses it: each argument
  is its own read-only input file, read back whole and passed to `exec`. It runs in
  `/workspace` as UID 1000, stdin empty, with its own empty HOME and `/tmp`.
- **Inputs** are mounted read-only, byte for byte, at `/workspace/inputs/PATH` (an empty
  read-only mount with none): relative plain segments, none starting with a dot, 768
  KiB and 1000 files in all.
- **Output** is every regular file it leaves under `/workspace` apart from its inputs,
  read from the export outside the sandbox and copied to `files/PATH` with its SHA-256.
  Symlinks, devices, `..` and `.git` paths are skipped and counted; a hard link, more
  than 10,000 files, or two paths that would be one on a case-insensitive disk fail it.
- **A model is optional.** With none, the token grants no model or operation and the
  gateway refuses every model call. With `--model ID --operation ID --billing CLASS`
  it gets that one grant.
- **The record** says what ran: `command.argv_sha256`, each input's SHA-256, the image
  as requested and resolved, the UIDs, and `run.request_sha256`.

## Receipts: one launch per key

With `--key KEY`, the output directory is the key's receipt: `<receipts>/<sha256(KEY)>`,
under `--receipts DIR`, else `$BLACKSAND_RECEIPTS`, else
`$XDG_STATE_HOME/blacksand/k8s-receipts`. Keep it on the runner's durable disk.

**Provision the root once** with `k8s setup` on the runner: each missing directory is
made and its name synced into its parent, and only then a `READY` marker is written. A
run never creates the root and refuses one without `READY`.

- **The claim.** One `mkdir` of the key's directory, never checked first, so exactly one
  runner process wins. Before the run touches the cluster or the gateway, `claim.json`
  is written and synced: the key, the request's digest, the run's local ID and
  deadline, and the full issuer, run and session IDs the gateway knows it by.
- **The record** is renamed into place last, after the files it names are synced.
- **Nothing deletes a receipt.** Teardown and reconcile act only on cluster objects.

| `k8s status --key KEY [--json]` | Meaning | `k8s run` with the same key |
|---|---|---|
| `completed`, with the record | The run ended, whatever its status. | Same request: the record, nothing launched. Changed request: refused, `request-changed`. |
| `claimed`, no record | **Unknown.** Never relaunch it. | Refused, `claimed` (or `request-changed`). |
| `unclaimed` | No receipt. | It runs. |

`--replay-only` reads a matching receipt without constructing another run or
contacting Kubernetes or the gateway; a missing or malformed one is refused, never a
reason to fall back to `run`. Receipts of earlier versions (`blacksand.run/1`, a
per-run proxy's sealed audit) are still read and verified, never written.

The request digest covers everything that decides what a run does: the grants, the
images, the agent's launch profile (its script and settings), the gateway by issuer,
prefix, audience, name, ports, image and policy digest (never the key or bearer
files, or how the runner reaches it), and each intranet endpoint by name and the
user's issuer and subject. No token byte counts: fresh tokens for the same user
match. **One runner per cluster** is assumed: receipts live on its disk.

## Acting as the user on intranet endpoints

Any adapter can call the gateway policy's intranet endpoints as the user who started
the run:

```sh
curl --cacert "$BLACKSAND_GATEWAY_CA" -H "Authorization: Bearer $BLACKSAND_RUN_KEY" \
  "$BLACKSAND_INTRANET_URL/wiki/pages/42"
```

The endpoints (origin, base path, audience, CA, operations, header lists) are the
gateway's signed policy, not the runner's. The caller supplies one short-lived JWT per
endpoint, from a file or a process substitution, never as an argument:

```sh
./blacksand k8s run … --intranet-token wiki=<(sso-cli get-token --audience api://wiki)
```

The runner checks each before anything is touched: a JWT of at most 16 KiB with a
numeric `exp`, living at least another minute and ending no more than an hour after the
run's deadline. It sends them only in the admission's `delegations` (and each renewal),
over the private control plane; never to the cluster, the sandbox, the claim or the
record. The record keeps audience, subject, issuer, token id and expiry under
`delegation`. The gateway checks each call's audience and expiry against its endpoint
and adds the token; the endpoint verifies it and sees the user.

Use narrow, read-only operation tables: the agent reads untrusted content, and an
allowed write is the user's write.

## What it protects against

- **The host kernel, mostly.** gVisor intercepts the agent's syscalls.
- **Other runs' files.** Each run gets new, empty volumes and a new Sandbox and Pod.
- **The owner's logins.** Only the gateway holds them; the sandbox holds a random run
  key, which works only while the gateway has the run admitted (its token renewed, its
  deadline ahead, not killed) and only for its grants.
- **Network access beyond the grants.** DNS, IPv4 and IPv6, the node, other Pods and
  Services, from a Pod's first instruction: the node floor, then NetworkPolicy, then the
  run key at the gateway.
- **Unverifiable evidence.** The run's receipt and lines are checked outside the
  gateway; anything missing, unknown or inconsistent makes the run incomplete.
- **A falsified patch.** The patch is made outside the cluster from the original base.

It doesn't protect against:

- data that leaves to a granted destination, or in the prompt and context sent to a
  model provider;
- a gVisor or kernel escape, or a compromised node or cluster admin;
- a compromised gateway, which exposes the installation's logins;
- anyone who can read the Sandbox: the run key spends the run's remaining grant until
  its deadline or a kill;
- the gateway lying about its own records: the receipt check proves the lines are
  whole as exported, not that they were written honestly. Pin heads externally.

The patch is the agent's output: review it before you apply it. A local cluster is
development evidence; isolation claims for EKS need their own checks.

## EKS

The same run on Amazon EKS. **Status:** built, and tested against stand-ins; not yet
run on AWS. No workload has an AWS identity: no Pod Identity, no IAM role for any Pod.
The gateway holds subscription grants on its own volume.

```
EKS · VPC CNI, network policy in strict mode · agent-sandbox
  ├ node group "system"   node subnet   untainted  CoreDNS, the agent-sandbox controller
  ├ node group "egress"   proxy subnet  tainted    the gateway only; its subnet is the range the floor admits
  └ node group "sandbox"  node subnet   tainted    gVisor Sandboxes, the floor in their user data:
        pod interfaces (eni*) reach only TCP 3128/8080 in the proxy subnet; nothing on the node
one NAT gateway: the gateway's vendor and allowlisted destinations, node bootstrap; ECR for images
```

What changes from k3s:

- **Each node group has its own floor.** The floor matches sandbox Pods' host
  interfaces and admits only the floor's two ports in the egress group's subnet;
  NetworkPolicy narrows that to the gateway's Pod.
- **The range is checked before anything is created.** `eks-label` labels nothing
  unless every egress node is inside the range and every other node outside it. Every
  run checks the nodes and Pods: a Pod on an egress node, or with an address in the
  range, must be the gateway (or its init Pod) or one of the cluster's own DaemonSets
  in `kube-system`: `aws-node` and `kube-proxy` on the node's network, and the EBS CSI
  driver's `ebs-csi-node` on a Pod address (the state volume needs it). None of them may
  declare a floor port (3128 or 8080) as a container or host port, and each must keep its
  network mode. The gateway outside the range stops the run before it is admitted. Keep
  the egress subnet dedicated: the check runs at each start; it is not admission control,
  and a port a process opens without declaring it isn't seen.
- **The kubelet requires the floor** and the floor requires runsc; kubelets can't set
  the protected label (`eks-label`, an admin, copies each group's candidate label).
- **Strict mode needs explicit system allows** in `kube-system` and
  `agent-sandbox-system`; the gateway's install renders its own egress policy, never a
  broad allow.
- **The state volume** needs a CSI class with `ReadWriteOncePod`: the install refuses
  a class whose driver isn't verified for it (none is yet). `eks/cluster.yaml` doesn't yet
  add the EBS CSI driver, whose controller needs an AWS identity for volume calls: an
  owner decision, since no workload here has one today.

### Stand-up

Set your choices once, at the top of one shell; everything else is read from AWS as it
comes into being.

```sh
REGION=<region>            # the cluster's Region
CLUSTER=<cluster name>
```

1. **On the Mac:** AWS CLI v2, eksctl, kubectl, crane.
2. **Sign-in:** an IAM Identity Center user with an admin permission set, then
   `aws configure sso --profile <profile> && aws sso login --profile <profile>`,
   `export AWS_PROFILE=<profile> AWS_REGION=$REGION`,
   `ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)`.
3. **Images**, mirrored by digest to ECR (`ECR=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com`):
   the two Node images, the tools image (`sh images/agent-tools.sh out`), and the
   gateway image from the verified release.
4. **Cluster:** fill in [`eks/cluster.yaml`](eks/cluster.yaml) (its header lists each
   placeholder), `eksctl create cluster -f cluster.yaml --without-nodegroup`, read the
   two private subnets, then
   `./blacksand k8s eks-nodegroups --cluster $CLUSTER --region $REGION --proxy-subnet <id> --node-subnet <id> > nodegroups.yaml`
   (read it: the sandbox group's script runs as root) and `eksctl create nodegroup -f nodegroups.yaml`.
5. **Cluster setup**, as an admin: `./blacksand k8s eks-label --proxy-cidr $PROXY_CIDR`
   (again after any node is added or replaced), agent-sandbox pinned by digest (not its
   router: its NetworkPolicy opens TCP 9090 to every Pod), then
   `./blacksand k8s setup --eks --proxy-cidr $PROXY_CIDR`.
6. **The gateway:** `./blacksand k8s gateway-install … --storage-class <RWOP CSI class> --init`
   ([above](#install-the-gateway)). Refused until the class's driver is in
   `RWOP_VERIFIED`, which waits on the EBS CSI controller's identity (an owner decision).
7. **A run:** as on k3s, with the images from ECR.

### Acceptance checks

`test/eks-journey.deep.test.ts` runs A2–A5 and A7 (its header lists the environment):

- **A2 floor alone:** gVisor probes on the sandbox node reach the floor's ports on an
  egress node and nothing else (node, API, DNS, CoreDNS, the controller, IMDS, IPv6),
  while a runc control reaches each.
- **A3 strict mode alone:** a plain Pod in a namespace with no policy never connects.
- **A4 fake-agent runs:** complete records with verified receipts, every bypass refused,
  a foreign policy stops a run, nothing left.
- **A5 credentials:** no `ASIA…` key, control bearer, signing key or `AWS_` variable
  anywhere a sandbox can read, and no AWS identity on any Pod, the gateway's included.
- **A7 real agents** through the gateway: stream, call tools, edit the repository.
- `test/gateway-cluster.deep.test.ts` (spec §10, any floor): two concurrent jobs, the
  reachability matrix, TLS CONNECT, DNS and private bypass refused, the pins, raw
  receipt pagination, the gateway Pod deleted mid-run (an honest incomplete outcome),
  one writer, and recovery on the replacement.

### Teardown

```sh
eksctl delete cluster -f cluster.yaml --wait
aws ecr delete-repository --repository-name <each repository> --force
aws ec2 describe-nat-gateways --filter Name=state,Values=available --query 'NatGateways[].NatGatewayId'
aws ec2 describe-network-interfaces --filters Name=status,Values=available --query 'NetworkInterfaces[].NetworkInterfaceId'
```

Each list should be empty, and the retained state volume's EBS disk deleted by hand
once its records are archived.

## Tests

Fast (`npm test`): manifests (the gateway's StatefulSet, volume, init Pod and
policies; the sandbox's hostAliases) and the floor's files; the runner's control client
(settings, runner-only files, TLS for the fixed name, receipt paging and verification,
the renewal schedule, the summary by operation kind); the installer (`install.test.ts`:
the release checked and the storage mode chosen before anything is applied, the install
order); the release manifest (`release.test.ts`: strict parsing, read from a signed
commit, install and launch pins); the run against a scripted kubectl and a
loopback control plane (`test/fixtures/fake-gateway.ts`): preflight refusals,
admission before the sandbox, a launch that isn't the release's, renewal and
re-admission after `run_unknown`, a refused renewal and the deadline cutting the agent,
a moved gateway Pod, close, paging, tampered receipts, and what never reaches the sandbox or
the record; the record checks (run/2, and run/1 read-only); the full-access rule for
every adapter; the CLI; the command adapter; receipts (racing runner processes, a
runner killed between claim and record, changed requests); the trusted collector; the
EKS profile; and the service proxy's pure pieces.

Deep, each skipped unless its header's environment is set: `journey.deep.test.ts` (a
real cluster and its gateway: the floor alone, the fake agent's attacks, clean repeats,
a lost runner whose run the gateway ends at its deadline, the command adapter, and with
a tools image the real Claude Code and Codex), `eks-journey.deep.test.ts`,
`gateway-cluster.deep.test.ts`, and `service.deep.test.ts`.

## Long-lived mode

`src/longlived.ts` is the interface for an always-on agent: create, attach and stop, on
a persistent volume, with a run key and session that rotate per session. It isn't
implemented yet.

Admin-owned service principals still use the finite service proxy (`sandbox/proxy.ts`
in service mode), with HTTPS epochs, operator-held credentials and persisted audit
segments, until its own replacement is specified. See [Service proxy](SERVICE-PROXY.md).
