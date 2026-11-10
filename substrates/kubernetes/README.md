# substrate-k8s: coding agents in per-run Kubernetes sandboxes

`blacksand k8s run` runs one coding-agent task in a new, isolated Sandbox, then tears
the Sandbox down. You get:

- the patch;
- the agent's output;
- every connection the agent tried to make;
- a run record (`blacksand.run/1`) that says what ran, where, and under which policy.

The cluster needs:

- [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) v1beta1;
- gVisor;
- a NetworkPolicy controller that enforces policies;
- this component's egress floor on every node that runs sandboxes. The floor is a
  default-deny nftables rule set, described under [Setup](#setup).

It runs on k3s locally, or on EKS with the model on Amazon Bedrock ([below](#eks-and-amazon-bedrock): built
and tested against stand-ins, not yet run on AWS).

[DESIGN.md](DESIGN.md) has the design and threat model for agents that act as
their user (delegated auth), how it answers prompt injection, and the designs
for hosting interactive remote agents and a remote iOS simulator.

The `command` adapter runs a fixed command instead of an agent, and returns the files
it wrote. With a caller's `--key`, the output directory is a durable receipt, so one
key never launches twice.

## What a run is

```
caller (blacksand, outside the cluster)
  │ kubectl only: argv, manifests and the repository bundle on stdin, its own kubeconfig
  ▼
blacksand-egress namespace                   blacksand-runs namespace
  Pod p<id> (proxy network): the run's proxy  ◄─  Sandbox s<id> (sandbox network, gVisor, UID 1000)
   - CONNECT: run token, then allowlist  3128      ├ init: tripwire (reports; stops the run if it gets out)
   - one model operation, granted models 8080      ├ /workspace, /tmp, /home/agent: empty, this run only
     and local tools only, body rebuilt;           ├ /run/blacksand/inputs: prompt, steps, read-only
     the key is added here
   - intranet operations, if any         8080
     as the user: their token added here
   - sealed, numbered audit; expires              └ /opt/agent-tools: agent binaries, read-only image
  │
  ▼                     node egress floor: the sandbox network reaches only TCP 3128/8080 on the proxy network
allowlisted hosts · model backend · intranet    NetworkPolicy: only its own proxy; no DNS
```

1. **Preflight.** Blacksand deletes runs past their deadline, which is what a lost
   runner leaves behind. It deletes only objects it can tell belong to a run, by kind,
   name, role and owner, and each one by its UID. Anything else that carries a run
   label, it reports and leaves alone. It checks that both RuntimeClasses require the
   egress floor, and that a node has the floor. It refuses to run beside a
   NetworkPolicy it didn't create, because NetworkPolicies combine: another policy
   could allow traffic this one denies.
2. **Bundle.** Outside the cluster, Blacksand makes a git bundle of the repository's
   HEAD. Given a URL, it first makes a bare clone, also outside. The sandbox never needs
   to reach the git host.
3. **Proxy.** The proxy runs in its own Pod, on its own network. It gets the run's
   allowlist, its model route if it has one, its model grant, limits and expiry. Only this run's sandbox may connect to it, and only with the run token.
4. **Sandbox.** The sandbox gets the proxy's address and nothing else. The node's floor
   applies from the sandbox's first instruction. A tripwire tries cluster DNS once. If
   the lookup works, the floor is missing, and the tripwire stops the run.
5. **Clone and agent.** The sandbox clones the bundle. `agent.sh` runs with the prompt
   on stdin. A command run makes no bundle and clones nothing. Its argv runs in
   `/workspace`, with stdin empty.
6. **Freeze, export, seal.** Blacksand kills every agent process. It exports the
   workspace's files as a tar, without `.git`. Hard links are dereferenced, so every
   name carries its bytes. Then it seals the proxy, which closes the proxy's audit log.
7. **Teardown.** Teardown always runs, after a cancellation too. If the runner is lost,
   four backstops remain: both Pods' `activeDeadlineSeconds`, the proxy's own expiry,
   the Sandbox's `shutdownTime`, and the next `setup` or `run`, which deletes expired
   runs.
8. **Patch and record.** Outside the cluster, a git the agent never touched makes the
   patch, from the original base and the export. Blacksand checks the whole audit log:
   every entry numbered, the log sealed, and every request ended. For a command run,
   Blacksand instead copies the files out of the export, each with its digest.

## Agents have full access inside the sandbox

The sandbox is the security boundary, so agents run without an inner sandbox or
approval prompts:

- Codex runs with `sandbox_mode = "danger-full-access"` and
  `approval_policy = "never"`.
- Claude Code runs with `--permission-mode bypassPermissions`.

The run record keeps each agent's settings under `agent.settings`.

Codex's own sandbox, bubblewrap, needs user namespaces. A gVisor Pod doesn't grant them,
and granting them would weaken the Pod.

Full access is safe only because every sandbox Pod is locked down:

- It uses the sandbox RuntimeClass, gVisor, which schedules only onto nodes labelled
  with this egress floor.
- Every container runs as non-root, with privilege escalation off and every capability
  dropped.
- The Pod has no service-account token, no hostPath volume, and no host network, PID
  or IPC namespace.
- No provider key is mounted, by volume or by environment. The key exists only in the
  proxy's Pod.

`test/full-access.test.ts` checks both halves for every registered adapter. A new
adapter without full access fails it, and so does a change to any of these settings.
The `command` adapter is registered like the others, so the test checks its Pod's
lockdown too.

## Setup

Once per node, as root on that node, save the setup script, read it, then run it:

```sh
./blacksand k8s node-setup > node-setup.sh
less node-setup.sh
sudo sh node-setup.sh
```

The script:

- gives sandbox and proxy Pods their own networks, through containerd's per-runtime CNI
  config;
- installs the nftables floor;
- makes k3s require the floor at boot;
- labels the node with the floor's digest.

**Single-node only for now.** The label is ordinary node metadata, so anyone who
administers the cluster can set it, not only root on the node. The k3s floor also uses
node-local networking and k3s-specific configuration, so several k3s nodes aren't supported. On
EKS, the floor comes from each node group's own user data, and the label is a protected
`node-restriction.kubernetes.io/` one ([EKS and Amazon Bedrock](#eks-and-amazon-bedrock)).

Then, once per cluster, as an admin:

```sh
export BLACKSAND_KUBECTL='["kubectl","--context","lab"]'   # or a prefix that reaches the cluster
./blacksand k8s setup        # namespaces, RuntimeClasses, default-deny; deletes expired runs;
                             # provisions the receipts root (--receipts DIR) on this runner
```

Model credentials are Secrets in the `blacksand-egress` namespace, each with one key
named `key`. Paste the value on stdin, so it never appears in a command line or your
shell history:

```sh
kubectl create secret generic anthropic-key -n blacksand-egress --from-file=key=/dev/stdin
# paste the key, then Enter and Ctrl-D
```

The agent binaries come from the tools image, built by `images/agent-tools.sh`. It
installs Claude Code and Codex from their upstream releases, pinned by checksum, in one
reproducible layer. The script checks only the checksums. Whoever reviews a change to a
pin authenticates it with PGP or Sigstore, as the script's header says.

## Running

```sh
./blacksand k8s run --repo ~/code/project --prompt-file task.md \
  --agent codex \
  --route openai=https://api.openai.com@openai-key \
  --tools-image blacksand.local/agent-tools@sha256:… \
  --allow registry.npmjs.org:443 --max-model-requests 200 \
  --out runs/2026-11-01-task --json

./blacksand k8s run --repo ~/code/project --prompt-file task.md \
  --agent claude \
  --route anthropic=https://api.anthropic.com@anthropic-key \
  --tools-image blacksand.local/agent-tools@sha256:… \
  --out runs/2026-11-01-task-claude --json
```

The defaults:

- Codex runs `gpt-6.1-sol` with `model_reasoning_effort = "medium"`, set in its
  `config.toml`.
- Claude Code runs `claude-sonnet-5-5` with `CLAUDE_CODE_EFFORT_LEVEL=medium`. In Claude
  Code 2.1.309, that variable overrides `--effort`, the `effortLevel` setting and the
  model's default, for sub-agents too.

| Option | Meaning |
|---|---|
| `--agent fake\|claude\|codex\|command` | The adapter. `fake` is for tests: it edits a file, makes allowed and denied calls, and attacks the proxy and its own git. `command` runs `--argv` with `--input` files. See [The command adapter](#the-command-adapter). |
| `--route KIND=URL@SECRET` | The model route. `anthropic` uses the Messages API and sends the credential as `x-api-key`. `openai` uses the Responses API and sends it as `Authorization: Bearer`. The URL is an origin, with an optional path prefix. `KIND=bedrock-runtime:REGION` is Amazon Bedrock, signed with the proxy's own role ([below](#eks-and-amazon-bedrock)). |
| `--backend-model ID=BEDROCK_ID` | On a Bedrock route, what a model the run may name is called there: an inference profile, which also says which Regions may serve it. One per granted model; the grant itself stays in the agent's own ids. |
| `--model ID`, `--grant-model ID …` | The agent's model, and any other models the run may name. The proxy refuses every other model. The default is `gpt-6.1-sol` for codex and `claude-sonnet-5-5` for claude. `fake` needs one. |
| `--allow HOST:PORT` | One exact entry in the CONNECT allowlist. Wildcards and IP literals aren't accepted. A name that resolves to a private address is refused unless you give it with `--allow-private`. |
| `--image`, `--tools-image`, `--proxy-image` | Images, each pinned by digest. The agent and proxy default to Node 24.22.2 images: Debian bookworm for the agent, because it has git, and Alpine for the proxy. Claude and Codex need a tools image, or an `--image` that has their binary. |
| `--timeout SECONDS` | The agent's time limit, 1800 by default. Everything in the run expires 300 seconds after it. |
| `--max-model-requests N` | The proxy's request budget for the run: 2000 by default, at most 100000. Past it, the proxy refuses model requests. |
| `--intranet FILE` | Intranet endpoints the agent may call as the user, and the operations it may call (see below). |
| `--intranet-token NAME=FILE` | The user's token for endpoint NAME, read once, so a process substitution works. One per endpoint. |
| `--key KEY` | Your own ID for the run, copied into the record. The output directory becomes the key's receipt. See [Receipts](#receipts-one-launch-per-key). Use it instead of `--out`. |
| `--receipts DIR` | Where receipts live. The default is `$BLACKSAND_RECEIPTS`, else `$XDG_STATE_HOME/blacksand/k8s-receipts`. |
| `--replay-only` | With `--key`, read a matching completed receipt. Never provision, claim or launch. |

Exit code 0 means the run completed with all its evidence, the agent exited 0, and
Blacksand verified the cleanup. Anything else exits 4. Ctrl-C cancels the run. Teardown
still runs, and the record says `cancelled`.

## The command adapter

```sh
./blacksand k8s run --agent command \
  --argv '["python3","-I","inputs/refunds/attempt.py"]' \
  --input refunds/attempt.py=stage/refunds/attempt.py --input case.json=stage/case.json \
  --image registry.example/attempt-runtime@sha256:… \
  --key attempt/case-7/repeat-2 --json
```

- **What runs.** The command runs the argv you give as one JSON list. No shell parses
  it. The runner writes each argument to its own read-only input file (`argv.0`, …).
  The adapter's fixed `agent.sh` reads them back whole and passes the list to `exec`,
  with no `eval`, word splitting or globbing. A command run has no agent, prompt or
  repository. The command runs in `/workspace` as UID 1000, with stdin empty and its
  own empty HOME and `/tmp`.
- **Inputs.** Blacksand mounts each `--input PATH=FILE` read-only, byte for byte, at
  `/workspace/inputs/PATH`. With no inputs, `/workspace/inputs` is still an empty
  read-only mount, so nothing the command writes can land there. PATH must be relative
  and made of plain segments, and no segment may start with a dot. Inputs travel in
  the run's ConfigMap, so together they're limited to 768 KiB and 1000 files.
  Kubernetes projects each file from that ConfigMap, so its name is a symlink into a
  timestamped directory beside it.
- **Output.** The output is every regular file the command leaves under `/workspace`,
  apart from its inputs. Blacksand exports the workspace as a tar, with hard links
  dereferenced, and reads the tar outside the sandbox. The runner copies each file to
  `files/PATH` in the output directory and lists it in `result.files` with its
  SHA-256. It skips symlinks, devices, `..` paths and `.git` paths, never follows
  them, and counts them in `result.skipped_entries`. The run fails on a hard-link
  entry, on more than 10,000 files, or on two paths that would be one file on a
  case-insensitive disk. The runner keeps stdout and stderr as `agent.stdout` and
  `agent.stderr`. A command run makes no patch.
- **The model route is optional.** With no `--route`, the proxy's model listener has
  an empty route table, so it refuses every model request. Blacksand mounts no
  model credential in the proxy, and the sandbox's environment names no model. With
  `--route KIND=URL@SECRET --model ID`, the run gets that one route and grant, as an
  agent run does. A Bedrock route takes `--backend-model` too. Without a model route,
  the proxy uses the default ServiceAccount, which has no Pod Identity association.
  `--allow` and the EKS range checks work the same either way.
- **Intranet access is optional.** A command can take `--intranet` and
  `--intranet-token` like any adapter. Only its proxy mounts the user's token Secret.
  The command gets the intranet URL and operation list. See [below](#acting-as-the-user-on-intranet-endpoints).
- **The record.** It says what ran: `command.argv_sha256` (the SHA-256 of
  `JSON.stringify(argv)`), `command.inputs` (each input path's SHA-256), the image as
  requested and as resolved, the Sandbox's and Pod's UIDs, the runtime class, and
  `run.request_sha256`.

## Receipts: one launch per key

With `--key KEY`, the output directory is the key's receipt:
`<receipts>/<sha256(KEY)>`. The receipts root is `--receipts DIR`, else
`$BLACKSAND_RECEIPTS`, else `$XDG_STATE_HOME/blacksand/k8s-receipts`
(`~/.local/state/…`). Keep it on the runner's durable disk. You can't give both
`--key` and `--out`.

**Provision the root once.** Run `k8s setup` on the runner, with the same `--receipts`
or `BLACKSAND_RECEIPTS`. Setup makes each missing directory and syncs its name into
its parent. Only then does it write a `READY` marker in the root. A run never creates
the root, and it refuses a root without `READY`. So every claim sits in a directory
that a crash can't lose, even while another setup is still running or after one died.
Running setup again completes a root that a dead setup left without `READY`.

- **The claim.** The runner claims a key by making the key's directory with a single
  `mkdir`, without checking first. However many runner processes try, exactly one
  makes it. Before the run touches the cluster, the runner writes `claim.json` and
  syncs it to disk. The claim holds the key, the digest of the whole request, the
  run's id and its deadline. The runner writes every file completely. When a write is
  short, it writes the rest.
- **The record.** The runner renames `record.json` into place last, after it syncs
  the files the record names, and before the run reports anything.
- **Nothing deletes a receipt.** Teardown and reconcile act only on cluster objects.

| `k8s status --key KEY [--json]` | Meaning | `k8s run` with the same key |
|---|---|---|
| `completed`, with the record | The run ended, whatever its status. A failed record is final too. | With the same request, it returns the record and launches nothing. With a changed request, it refuses with `request-changed`. |
| `claimed`, with no record | **Unknown.** The runner stopped after its claim and before its record. Never relaunch it. | It refuses with `claimed`, or with `request-changed` if the request changed. |
| `unclaimed` | There's no receipt. | It runs. |

Recovery callers use `k8s run` with the original request arguments, `--key` and
`--replay-only`. That flag does not change the request digest. It reads an existing
matching receipt, including a persisted failed run, without constructing another run
or contacting Kubernetes. A missing root/key, incomplete or malformed receipt, or a
receipt removed after a status read is refused; no directory is created. A missing
answer means unknown, not proof that the original run did nothing. Never fall back
to ordinary `run` after this refusal.

For a claimed key, `status` also reports the claim's deadline, whether this runner's
clock has passed it, and the run's objects still in the cluster. These facts don't
prove that the run can no longer act. A runner process paused after its claim can
still create the run's objects later, and the cluster's clock isn't the runner's. So a
caller can't conclude "not performed" from them.

**One runner per cluster.** Blacksand assumes one runner per cluster. Receipts live on
that runner's disk, so a second runner with its own receipts could launch the same
key. The request digest counts a local repository by its path, not by its commit. The
record's `source.base` says which commit ran.

For intranet access, the request digest covers each endpoint's name, origin, base
path, audience, CA digest and operation table, plus the user's issuer (`iss`) and
subject (`sub`). Keyed intranet runs require both identity claims as non-empty
strings. The digest excludes token bytes, signatures, token IDs and expiry. Fresh
tokens for the same user match. Changing the user, issuer, endpoint audience or
operations needs a new key.

An ordinary keyed `run` still validates its supplied tokens, expiry included, before
it replays a receipt. `--replay-only` needs each token only for its issuer and
subject, so it still reads the receipt after the tokens expire. `status` needs no
intranet token.

## Acting as the user on intranet endpoints

Any adapter, including `command`, can call named intranet HTTPS endpoints as the
user who started the run. The user's token stays in the proxy. In the sandbox, each
endpoint is a plain HTTP route with the run token as its Bearer:

```sh
curl -H "Authorization: Bearer $BLACKSAND_RUN_TOKEN" "$BLACKSAND_INTRANET_URL/wiki/pages/42"
```

`/run/blacksand/inputs/intranet.json` lists the URL, endpoint names and operations.
It holds no credential. The policy file names what the run may call:

```json
{
  "endpoints": [
    {
      "name": "wiki",
      "url": "https://wiki.example.internal/base",
      "audience": "api://wiki",
      "ca_file": "internal-ca.pem",
      "operations": [
        { "id": "page.get", "method": "GET", "path": "/pages/*" },
        { "id": "search", "method": "GET", "path": "/search", "query": true }
      ]
    }
  ]
}
```

- `url` must use HTTPS. It names an origin and an optional plain base path.
- `audience` is the `aud` the user's token must carry for this endpoint.
- `ca_file` is optional and relative to the policy file. Its PEM replaces the default
  roots for this endpoint. Only a server signed by that CA gets the token.
- Each operation names a method and path template. `*` matches one segment. A final
  `**` matches the rest. A trailing slash is literal. Queries pass only with
  `"query": true`. Unknown keys are errors.

The caller supplies one short-lived JWT per endpoint. A desktop token command can
use its existing SSO session:

```sh
./blacksand k8s run … --intranet intranet.json \
  --intranet-token wiki=<(sso-cli get-token --audience api://wiki)
```

Give a file or process substitution, never the token as an argument. Each file is
read once, so process substitution keeps the token off disk. The token must be at
most 16 KiB, with a numeric `exp` and the endpoint's audience. It must live at least another minute,
and end no more than an hour after the run's deadline. Otherwise the run creates
nothing and takes no receipt claim.

After syncing the receipt claim, if the run has a key, the runner sends the tokens
on kubectl's stdin. They go into a per-run Secret in the egress namespace. Only the
proxy mounts it, read-only. Teardown deletes it by UID. The next run's reconcile
also deletes expired runs' Secrets. `k8s status --key` includes a claimed run's
Secret among its objects left. The record keeps audience, subject, issuer, token id
and expiry under `delegation`. Neither the claim nor the record holds the token.

For each call, the proxy checks the target, run token and operation table. Paths
must use plain segments: no `.` or `..`, empty segment except a trailing slash,
semicolon or percent-escape. An endpoint whose paths need escapes isn't supported.
Queries may carry escapes when the operation allows queries.

The proxy reads the token afresh, so a rotated Secret is used. It refuses a token
that isn't a printable JWT of at most 16 KiB, a token for another audience, an
expired token, or one within five seconds of expiry. A GET or HEAD call carries no
body.
It sends the request to the fixed origin and base path with the user's Bearer token.
It forwards only content-negotiation, conditional and MCP session headers. Responses
keep only content, caching, authentication-challenge and MCP session headers.
Cookies and redirect targets never pass through. Redirects are never followed.

The proxy cuts a response that contains the token, as written, percent-encoded,
base64 or behind JSON escapes, including one split across writes. Only bytes that
could begin the token wait for the next write. It refuses responses it cannot scan:
compressed responses, transfer codings other than plain chunked, and charsets other
than UTF-8, US-ASCII or ISO-8859-1, or more than one.
This catches careless reflection of the token's bytes. It cannot catch an endpoint
that transforms the token on purpose. Avoid debug, trace and echo operations.

Intranet calls have their own budget, apart from model calls. Each accepted call
has one numbered `accept` and one `end` in the sealed audit. Entries name the
endpoint, operation, audience, subject, token id and expiry, then status, bytes and
time. A 401 or 403 also records the OAuth error code, including a step-up challenge.
No path, query, header value or token is logged. The record lists calls under
`egress.intranet_calls`. The proxy reserves audit space for open calls. When the
audit fills, it refuses new work and counts further refusals in its closing marker.
The run then has incomplete evidence.

Use narrow, read-only operation tables. The agent reads untrusted content, and an
allowed write acts as the user's write. Write approvals and a token broker are
follow-up work in [DESIGN.md](DESIGN.md).

These limits still apply:

- A node or cluster admin can read the proxy's bearer tokens and use them until
  expiry. Deleted Secret bytes can remain in the datastore until compaction.
  Enable encryption at rest: k3s `--secrets-encryption`; EKS 1.28 and later enable it
  by default.
- The endpoint sees the user. The proxy's audit records what the agent did as them.
- The runner does not refresh tokens. Calls fail after expiry unless something
  rotates the Secret. A token that expires while connecting may reach its own
  endpoint, which must reject it.
- Kerberos-only endpoints need a gateway integrated with the identity provider.
- A hostile endpoint already holds its token. The echo check cannot stop it from
  giving the agent a transformed copy.

## What it protects against

- **The host kernel, mostly.** gVisor intercepts the agent's syscalls.
- **Other runs' files.** Each run gets new, empty volumes, and a new Sandbox and Pod.
- **Model and cloud credentials.** Only the proxy holds them. It uses them for one
  operation, for the granted models, and only until the run expires. A model answer
  passes the same guard as an intranet one: an answer that would hand back the key,
  or a Bedrock route's session token or signed `Authorization`, is cut, as are
  answers the proxy can't scan (a content coding, or a charset that doesn't write
  ASCII as itself).
- **Provider-side work for the run.** The proxy checks and rebuilds the request body
  before it reads the key. The body may carry only local tools, wherever the request
  offers them: functions, custom tools, namespaces of those, and client-run tool search.
  The proxy refuses web search, file search, MCP servers, remote files or URLs, other
  responses or conversations, background work, and OpenAI response storage
  (`store: true`). It also refuses any beta feature Claude Code doesn't use. Prompt
  caching is allowed, and the provider's own retention policy still applies.
- **Network access beyond the allowlist.** This covers DNS, IPv4 and IPv6, the node, and
  other Pods and Services, from a Pod's first instruction. Three layers enforce it: the
  node floor, then NetworkPolicy, then the run token at the proxy.
- **A falsified patch.** Blacksand makes the patch outside the cluster, from the
  original base.

It doesn't protect against:

- data that leaves to an allowlisted host, or in the prompt and context sent to the
  model provider;
- a gVisor or kernel escape;
- a compromised node or cluster admin;
- anyone who can read the Sandbox. It holds the run token, which works only against
  this run's proxy, and only until the run expires: its allowlist, its model route and,
  as the user, its intranet operations.

Before you rely on it:

- The patch is the agent's output, so review it before you apply it.
- A local cluster is development evidence. Isolation claims for EKS need their own
  tests on a real EKS cluster.
- The k3s node floor is single-node. On EKS, the floor comes from the sandbox node group's
  user data, with VPC CNI strict mode for NetworkPolicy, and isolation claims there need
  the acceptance checks under [EKS and Amazon Bedrock](#eks-and-amazon-bedrock).

## EKS and Amazon Bedrock

The same run on Amazon EKS, with the model on Amazon Bedrock. **Status:** built,
and tested against stand-ins (fast tests); not yet run on AWS. Every claim below
about EKS or Bedrock is untested until the acceptance checks pass.

```
Mac (SSO profile, kubectl, blacksand)
  │ kubectl → EKS public endpoint (your IP only)
  ▼
EKS 1.37 · VPC CNI, network policy in strict mode · Pod Identity agent · agent-sandbox v1.0.9
  ├ node group "system"   t4g.small  node subnet   untainted  CoreDNS, the agent-sandbox controller
  ├ node group "egress"   t4g.small  proxy subnet  tainted    run proxies only; its subnet is the proxy range
  │     ServiceAccount blacksand-proxy ─Pod Identity→ role ─SigV4→ bedrock-runtime in the cluster's Region
  └ node group "sandbox"  m7g.large  node subnet   tainted    gVisor Sandboxes, and the floor in its user data:
        pod interfaces (eni*) reach only TCP 3128/8080 in the proxy range; nothing on the node
        (no IMDS, no Pod Identity agent), no DNS, no other Pod, no IPv6
one NAT gateway: the proxies' allowlisted hosts, Bedrock, node bootstrap; ECR for images
```

What changes from k3s:

- **Bedrock uses the proxy's role.** A route `KIND=bedrock-runtime:REGION` signs
  requests with SigV4. Pod Identity gives short-lived credentials to the
  `blacksand-proxy` ServiceAccount alone. Only a proxy with a Bedrock route uses
  that account. A key route or a command without a model route uses the namespace's
  default account, which has no Pod Identity association. Sandboxes use that default
  account too, with no API token.
- **The proxy fetches its own credentials.** It reads only Pod Identity's fixed
  address and reads the token file afresh. It caches credentials until five minutes
  before expiry and never logs them. Without them, a model request gets 502
  `no-backend-credentials`. The role cannot use Bedrock API keys.
- **Agents keep their own APIs.** `bedrock-runtime` serves Messages at
  `/anthropic/v1/messages` and Responses at `/openai/v1/responses`. It runs no
  server-side tools or background work. The model grant uses the agent's model ids.
  `--backend-model` maps each one to a Bedrock inference profile. That profile also
  names the Regions that may serve the request. The proxy sends the mapped id,
  drops queries and `service_tier`, and pins `anthropic-version` to `2023-06-01`.
- **Each node group has its own floor.** Sandbox Pods use VPC CNI, so NetworkPolicy
  still covers them. The floor matches their host interfaces and admits only the
  proxy ports in the egress node group's subnet. Other runs' proxies share that
  subnet. NetworkPolicy and the run token keep each sandbox to its own proxy.
  Nothing may listen on those ports on an egress node itself.
- **The range is checked before creation.** `eks-label` labels nothing unless every
  egress node is inside the proxy range and every other node is outside it. Every
  run, including a command, checks the nodes and Pods before creating any object.
  A Pod on an egress node, or with an address in the range, must be a Blacksand
  proxy or one of the host-network DaemonSets `aws-node`, `kube-proxy` or
  `eks-pod-identity-agent`. These daemons use other ports. A proxy outside the range
  also stops the run before its sandbox starts.
- **The operator supplies the environment.** `eks-nodegroups` takes a cluster,
  Region and two subnet ids. It reads the subnets' CIDRs and zones from AWS. The
  egress group uses the proxy subnet. The system and sandbox groups use the node
  subnet. The two ranges must not overlap. The floor's digest includes the proxy
  range, so a changed range needs nodes with the matching floor.
- **Keep the egress subnet dedicated.** The range check runs at each start; it is
  not admission control. Keep other workloads off the egress pool. Non-Kubernetes
  resources in that subnet are invisible to the census. The floor admits their
  proxy ports, though each sandbox's NetworkPolicy still blocks them.
- **The kubelet requires the floor.** The sandbox group's user data enables the
  floor first. Once that succeeds, the kubelet requires the floor and the floor
  requires runsc. An earlier bootstrap failure can leave a node without either.
  Such a node cannot run gVisor. Each run's tripwire also checks the floor where
  its sandbox lands.
- **Kubelets cannot set the selected label.** Each group registers with a candidate
  label. An admin runs `eks-label` to copy it to the protected
  `node-restriction.kubernetes.io/…` label. The digest covers the user data, proxy
  range and gVisor archive hash. `run` recomputes it from the RuntimeClass's range.
- **Strict mode needs explicit system allows.** `setup --eks` allows traffic in
  `kube-system` and `agent-sandbox-system`, and egress for proxies. The runs
  namespace gains no access.
- **Each proxy Pod has an owner.** Its ConfigMap owns it, on k3s too. AWS warns
  that policy enforcement may be unreliable for a Pod without an owner.

Models and data retention: the gate runs Claude Code on Claude Sonnet 5.5
(`us.anthropic.claude-sonnet-5-5`), with the account's Bedrock data retention
set to `none`. GPT models (Codex's `gpt-6.1-sol`) wait for zero-data-retention
approval: they retain flagged traffic, so under `none` Bedrock refuses them.
Nothing in the code singles out a model: which models a run may use is its
grant, and retention is the account's policy.

### Stand-up (one sitting, 2–3 hours, mostly waiting)

Use one shell for the whole stand-up, and set your choices once, at the top. The
examples are ours: US East (Ohio), with the US inference profile for Claude Sonnet
5.5, which may serve a request from any of its US destination Regions. Everything
else is read from AWS as it comes into being: `ACCOUNT_ID` (step 2), `MODEL_ARNS`
(3), `ECR` (4), and the zones, `NODE_SUBNET` and `PROXY_SUBNET` (5).

```sh
REGION=us-east-2                     # the cluster's Region, where the proxy calls Bedrock
CLUSTER=blacksand-gate               # the cluster's name; its proxy role is $CLUSTER-proxy-bedrock
MODEL=anthropic.claude-sonnet-5-5    # the model, on Bedrock
PROFILE=us.$MODEL                    # the inference profile the proxy may invoke
```

1. **On the Mac:** AWS CLI v2 2.27.42 or later, eksctl, kubectl 1.37, crane, curl
   7.75 or later. Turn off any TLS-intercepting VPN or proxy for `*.amazonaws.com`
   and `*.api.aws`.
2. **Sign-in:** an AWS Organization, IAM Identity Center (the *organization*
   instance: an account instance can't sign in to accounts), a user, and the
   `AdministratorAccess` permission set assigned to the account. Then:
   ```sh
   aws configure sso --profile blacksand-admin && aws sso login --profile blacksand-admin
   export AWS_PROFILE=blacksand-admin AWS_REGION=$REGION
   ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
   ```
3. **Bedrock:** submit Anthropic's first-time-use form, then make the first call
   to Claude Sonnet 5.5 yourself in the console playground (it subscribes the
   account, which needs your Marketplace permissions). Check it, read the
   profile's destination models, and set retention to `none` in each of their
   Regions (each `printf` feeds curl its credentials on stdin, never in a command
   line):
   ```sh
   aws bedrock get-foundation-model-availability --model-id $MODEL   # AVAILABLE
   MODEL_ARNS=$(aws bedrock get-inference-profile --inference-profile-identifier $PROFILE --query 'models[].modelArn' --output json | tr -d ' \n')
   echo $MODEL_ARNS   # the model in each Region the profile may send a request to
   eval "$(aws configure export-credentials --format env)"
   for r in $(aws bedrock get-inference-profile --inference-profile-identifier $PROFILE --query 'models[].modelArn' --output text | tr '\t' '\n' | cut -d: -f4); do
     printf 'user = "%s:%s"\nheader = "x-amz-security-token: %s"\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" "$AWS_SESSION_TOKEN" |
       curl -fsS -K - -X PUT "https://bedrock.$r.amazonaws.com/data-retention" --aws-sigv4 "aws:amz:$r:bedrock" \
         -H 'content-type: application/json' -d '{"mode":"none"}'
   done
   ```
   Check Service Quotas for the model's cross-Region tokens per minute and for
   5 or more on-demand Standard vCPUs, and set a budget alarm.
4. **Images**, mirrored by digest (no Docker Hub at pull time), and the tools
   image (`sh images/agent-tools.sh out` on Linux, which prints its digest):
   ```sh
   ECR=$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com
   for r in blacksand/node blacksand/agent-tools; do
     aws ecr create-repository --repository-name $r --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true
   done
   aws ecr get-login-password | crane auth login $ECR -u AWS --password-stdin
   crane copy docker.io/library/node@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413 $ECR/blacksand/node:agent
   crane copy docker.io/library/node@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 $ECR/blacksand/node:proxy
   crane digest $ECR/blacksand/node:agent; crane digest $ECR/blacksand/node:proxy   # the same two digests
   mkdir tools && tar -xf out/agent-tools.oci.tar -C tools && crane push tools $ECR/blacksand/agent-tools:tools
   ```
5. **Cluster:** pick two zones that have the sandbox group's instance type, and
   fill in the template [`eks/cluster.yaml`](eks/cluster.yaml) (its header lists
   each placeholder):
   ```sh
   zone() { aws ec2 describe-instance-type-offerings --location-type availability-zone --filters Name=instance-type,Values=m7g.large \
     --query "sort(InstanceTypeOfferings[].Location)[$1]" --output text; }
   ZONE_A=$(zone 0) ZONE_B=$(zone 1); echo $ZONE_A $ZONE_B   # the node subnet's zone, then the proxy subnet's
   sed -e "s|<CLUSTER>|$CLUSTER|g; s|<REGION>|$REGION|g; s|<ZONE_A>|$ZONE_A|g; s|<ZONE_B>|$ZONE_B|g; s|<ACCOUNT_ID>|$ACCOUNT_ID|g" \
     -e "s|<INFERENCE_PROFILE_ID>|$PROFILE|g; s|<DESTINATION_MODEL_ARNS>|$MODEL_ARNS|g" substrates/kubernetes/eks/cluster.yaml > cluster.yaml
   grep -n '<' cluster.yaml   # what's left: your public IP and the vpc-cni version, by hand
   ```
   Then create the cluster, read its two private subnets, and make the node groups:
   ```sh
   eksctl create cluster -f cluster.yaml --without-nodegroup --dry-run && eksctl create cluster -f cluster.yaml --without-nodegroup
   VPC=$(aws eks describe-cluster --name $CLUSTER --query cluster.resourcesVpcConfig.vpcId --output text)
   private_subnet() { aws ec2 describe-subnets --filters Name=vpc-id,Values=$VPC Name=availability-zone,Values=$1 \
     Name=map-public-ip-on-launch,Values=false --query 'Subnets[].SubnetId' --output text; }
   NODE_SUBNET=$(private_subnet $ZONE_A) PROXY_SUBNET=$(private_subnet $ZONE_B); echo $NODE_SUBNET $PROXY_SUBNET   # one each
   ./blacksand k8s eks-nodegroups --cluster $CLUSTER --region $REGION --proxy-subnet $PROXY_SUBNET --node-subnet $NODE_SUBNET \
     > nodegroups.yaml   # read it: the sandbox group's script runs as root
   PROXY_CIDR=$(aws ec2 describe-subnets --subnet-ids $PROXY_SUBNET --query 'Subnets[0].CidrBlock' --output text)   # as eks-nodegroups read it
   eksctl create nodegroup -f nodegroups.yaml --dry-run && eksctl create nodegroup -f nodegroups.yaml
   aws eks update-kubeconfig --name $CLUSTER --alias $CLUSTER
   ```
6. **Cluster setup**, as an admin:
   ```sh
   export BLACKSAND_KUBECTL="[\"kubectl\",\"--context\",\"$CLUSTER\"]"
   ./blacksand k8s eks-label --proxy-cidr $PROXY_CIDR   # and again after any node is added or replaced
   curl -fsSLO https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.9/sandbox-with-extensions.yaml
   shasum -a 256 sandbox-with-extensions.yaml   # 4bf9ee5558e9a663f91cfa5963e96f2591bfaa1dcf79f03bfab65bc5d65cc699
   kubectl --context $CLUSTER apply --server-side -f sandbox-with-extensions.yaml
   kubectl --context $CLUSTER -n agent-sandbox-system set image deployment/agent-sandbox-controller \
     '*=registry.k8s.io/agent-sandbox/agent-sandbox-controller@sha256:ef1a1a3076afc996e711c44b388fbb7ffb7cd6858953d7e685166b299d77bd38'
   ./blacksand k8s setup --eks --proxy-cidr $PROXY_CIDR
   ```
   Don't install agent-sandbox's router: its NetworkPolicy opens TCP 9090 to every Pod.
7. **A run:**
   ```sh
   ./blacksand k8s run --repo ~/code/project --prompt-file task.md --agent claude \
     --route anthropic=bedrock-runtime:$REGION --backend-model claude-sonnet-5-5=$PROFILE \
     --image $ECR/blacksand/node@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413 \
     --proxy-image $ECR/blacksand/node@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85 \
     --tools-image $ECR/blacksand/agent-tools@sha256:… --out runs/eks-1 --json
   ```

### Acceptance checks

The deep test runs A2–A5 and A7 (its header lists the environment):

```sh
BLACKSAND_K8S_EKS_PROXY_CIDR=$PROXY_CIDR BLACKSAND_K8S_REGION=$REGION BLACKSAND_K8S_REGISTRY=$ECR/blacksand/node \
BLACKSAND_K8S_TOOLS_IMAGE=$ECR/blacksand/agent-tools@sha256:… \
BLACKSAND_K8S_BEDROCK="{\"claude-sonnet-5-5\":\"$PROFILE\"}" \
  node --test substrates/kubernetes/test/eks-journey.deep.test.ts
```

- **A1 Bedrock auth:** a signed request reaches `/anthropic/v1/messages` (A7's runs)
  and `/openai/v1/responses` (a GPT call that's refused for its model or retention,
  not its signature). AWS documents only API keys on the Messages path; if it
  refuses SigV4, that route's fallback is a short-term Bedrock key minted by the
  proxy from the same credentials (not built; see `sandbox/proxy.ts`), with the
  role's bearer-key Deny narrowed to short-term keys.
- **A2 floor alone:** gVisor probes on the sandbox node reach the proxy ports on an
  egress node and nothing else (node, API, DNS, CoreDNS, the controller, IMDS, the
  Pod Identity agent, the VPC resolver, IPv6), while a runc control reaches each.
- **A3 strict mode alone:** a plain Pod in a namespace with no policy never connects.
- **A4 fake-agent runs:** complete records, every bypass refused, a foreign policy
  stops a run, nothing left.
- **A5 credentials:** no `ASIA…` key, model key, Pod Identity volume or `AWS_`
  variable anywhere a sandbox can read; the proxy's stored Pod has Pod Identity's.
- **A6 IAM bounds** (by hand, from a test Pod with the proxy's account): another
  profile and a bearer key are denied; CloudTrail shows the session's namespace,
  account and Pod tags.
- **A7 real agents:** Claude Code on Sonnet 5.5 streams, calls tools, edits the
  repository; the record has each call's returned model id.
- **A8 node controls** (by hand): the kubelet can't set the protected label; a
  sandbox stays Pending on a node without it; IMDS fails from Pods on every group;
  restarting `aws-node` mid-run leaves A2's targets blocked.
- **A9 retention** (by hand): under `none`, a Responses call with `store: true` is
  refused, Sonnet 5.5 works, and GPT-6.1 Sol's answer is recorded.
- **A10 concurrency** (by hand): two runs at once; sandbox A can't reach proxy B,
  and proxy B refuses A's token.

### Cost

About **$0.27 an hour, $6.50 a day** for the infrastructure, at US East (N. Virginia)
list prices on 2026-10-29 (prices differ by Region: check yours): EKS $0.10, the three
instances $0.115, the NAT gateway and its address $0.05, disks $0.007. Tokens are
extra: about $2.20 per million in and $11 per million out for Claude Sonnet 5.5 on the
US profile, roughly $0.25 to $1 per real run. Runs against the fake model cost
nothing more.

### Teardown

```sh
eksctl delete cluster -f cluster.yaml --wait
for r in blacksand/node blacksand/agent-tools; do aws ecr delete-repository --repository-name $r --force; done
aws cloudformation list-stacks --query "StackSummaries[?starts_with(StackName,'eksctl-$CLUSTER-') && StackStatus!='DELETE_COMPLETE'].StackName"
aws ec2 describe-nat-gateways --filter Name=state,Values=available --query 'NatGateways[].NatGatewayId'
aws ec2 describe-addresses --query 'Addresses[].AllocationId'
aws ec2 describe-network-interfaces --filters Name=status,Values=available --query 'NetworkInterfaces[].NetworkInterfaceId'
```

Each list should be empty. Look at Cost Explorer the next day.

### Not yet shown natively

- Anything on AWS: every EKS and Bedrock claim here is from stand-ins until the
  checks above pass.
- SigV4 on Bedrock's Messages path (A1), its SSE streaming, and what Claude Code
  sends there (betas, `tool_choice` beyond `auto`/`none`, `context_management`).
- eksctl's NodeConfig (`overrideBootstrapCommand`) on a managed AL2023 group, the
  gVisor archive's layout and `zstd` on AL2023: a sandbox node that never joins
  is the symptom of any of them.
- Strict mode's handling of kubelet probes and of egress for Pods with only
  ingress policies, and whether an owner makes policy reliable on the proxy Pod.
- Pod Identity's token readable by the proxy's user (UID 1000), and its credential
  lifetime under load.
- The IAM policy's condition values, and whether `none` in the cluster's Region
  governs the profile's other destination Regions (each is set to `none`).
- gVisor's systrap on Graviton itself (the lab's arm64 ran in a VM).
- The zone and subnet queries in step 5, and the template filled in by `sed`.
- GPT models, until zero-data-retention approval.

## Tests

Fast (`npm test`):

- manifests and the node floor's files;
- policy and the run record checks;
- the full-access rule, and the Pod lockdown it relies on, for every adapter;
- the CLI's defaults;
- the proxy, with real sockets on loopback: SSRF attempts, grants, limits, audit
  pairing and sealing, expiry, and model answers that echo the key or Bedrock's
  credentials (`test/model-guard.test.ts`);
- its Bedrock route the same way (`test/bedrock.test.ts`): the SigV4 signer against
  AWS's test vectors, the Pod Identity credential provider against a fake agent, and
  signed requests to a fake Bedrock that recomputes each signature;
- the EKS profile (`test/eks.test.ts`): the node groups' user data and its digest,
  the RuntimeClasses, `eks-label`, and a run against a scripted EKS cluster;
- its intranet routes the same way: traversal and encoded targets, the
  operation table, the user's token (added, checked, rotated; echoes cut and
  unscannable responses refused), cookies and redirects, CA pinning, and an
  audit with no token, path or query;
- the trusted collector against a real repository, including the replace-object attack;
- the run orchestration against a scripted kubectl;
- the command adapter: its argv through `sh` and `dash` with hostile arguments, its
  inputs, its file collection (hard links, symlinks, case collisions), and refused specs;
- command runs with intranet access: token-free receipts and request digests, fresh
  tokens on retry, synced claims before Secrets, cleanup after partial creation, and
  EKS range checks and identity selection;
- receipts: six runner processes racing for one key, a runner killed between its claim
  and its record, a setup still running, changed requests, and cleanup that never
  touches a receipt.

Deep:

- `test/proxy-load.deep.test.ts` sends a 200-request burst against the limits.
- `test/journey.deep.test.ts` runs against a real cluster. It covers the floor alone,
  without NetworkPolicy, against a matched control. It also covers the fake agent's
  attacks, clean repeat runs and a lost runner. With `BLACKSAND_K8S_TOOLS_IMAGE` set,
  it runs the real Claude Code and Codex at their default models against a fake model
  backend. Codex edits with apply_patch, then runs a probe that may reach only its
  proxy. It also runs a command under a receipt, with argv as data, read-only inputs, a
  hard link, and no model route. The file's header lists the environment it needs.
- `test/eks-journey.deep.test.ts` runs the same on EKS, with the real agents on Bedrock
  (acceptance checks A2–A5 and A7). It's skipped unless its environment is set, and it
  hasn't run yet.

## Long-lived mode

`src/longlived.ts` is the interface for an always-on agent: create, attach, and stop,
on a persistent volume. It isn't implemented yet.

Admin-owned service principals use the same proxy, and the same intranet route,
with finite HTTPS epochs, operator-held file-backed credentials in place of a user's
token, and persisted audit segments. See [Service proxy](SERVICE-PROXY.md)
for its configuration, capability delivery and Kubernetes packaging contract.
