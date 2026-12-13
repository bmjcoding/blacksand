# Remote agents that act as their user: delegated auth, remote hosting and a remote simulator

Status, 2026-11-01: part 1's first build (A) is implemented in `substrates/kubernetes`, with
fast tests and a native lab gate (k3s, gVisor, a real identity provider, an endpoint that verifies
the JWT itself). Parts 2 and 3 are designs with lab gates. Generic by construction: "an enterprise intranet
behind SSO", "an identity provider (IdP)", "a cluster" (k3s locally, EKS in production). The
intranet, its endpoints and its identity claims are illustrative, not any organization's.

**2026-12-12: one gateway replaces the per-run proxy.** Every run now goes through the
installation's one gateway (`services/gateway`, spec "One Blacksand gateway" v2.1): the runner
admits each run over a private control plane with a short-lived Ed25519 token and the user's
tokens as `delegations`, the sandbox holds only a random run key, and the run's evidence is its
frozen receipt in the gateway's hash-chained record stream. Below, "the gateway" is that process.
Where a row's evidence label came from the per-run proxy (its sealed audit, its Pod, its Secret),
the label stays as history and the gateway's own suite and the disposable-cluster gate re-earn it;
nothing here claims the gateway has passed a native run yet.

Evidence labels used throughout:
- **native**: observed on real infrastructure (a real cluster, IdP or host);
- **synthetic**: shown by tests against stand-ins (loopback servers, fake tokens, a scripted kubectl);
- **untested**: a design claim nobody has exercised yet;
- **sourced**: taken from a standard or vendor document, named where it's used.

## Summary of decisions

| # | Decision | Why |
|---|---|---|
| 1 | The agent never holds a user credential. Intranet endpoints are HTTPS routes on the gateway, which adds the user's token per request. | Anything inside a full-access sandbox is assumed hostile; a credential it can read is a credential it has. The gateway already does this for the owner's model logins. |
| 2 | Tokens are short-lived JWTs, one per endpoint, bound to that endpoint's audience (`aud`), checked before the run starts and again before every request. | "Short-lived" and "audience-scoped" become checkable facts, not hopes. A token for one endpoint is useless at another. |
| 3 | First build: the user's desktop mints the tokens at run creation (it's already signed in through SSO). Production: a broker exchanges a user token at the IdP (RFC 8693 or the IdP's on-behalf-of flow). The gateway is identical in both. | The first build creates no new standing privilege anywhere. The broker adds one well-understood privilege in exchange for IdP policy on every exchange, per-use IdP logs and runs longer than one token. |
| 4 | Each endpoint has a fixed operation table: method, path template, query allowed or not. Read-only tables by default. | With full access in the pod, the operation table is the real authorization boundary, whatever tools the agent uses. |
| 5 | No Kerberos delegation from a service identity (S4U2Self/S4U2Proxy) as a general mechanism. Kerberos-only endpoints sit behind an IdP-integrated gateway. | A service that can do protocol transition plus constrained delegation can impersonate any non-sensitive user, with power its own specification compares to the KDC's (sourced: MS-SFU §5.1). |
| 6 | MCP servers that need the user's identity run inside the pod with no credentials; the gateway authenticates their HTTP calls. | The only token holder is one small, tested component. MCP servers (often third-party) never become confused deputies. |
| 7 | Interactive remote agents: the T3 server runs inside the pod; the desktop is a pure client that opens the connection. | T3 already assumes server, agent and workspace are on one machine. The pod gets no path back to the user's machine. |
| 8 | Remote iOS simulator: a pool of always-on cloud Mac hosts, one fresh macOS VM per run, reachable only through the gateway. | macOS hosts have a 24-hour minimum allocation, so per-run hosts don't work; a per-run VM is the isolation unit. |

## System context and trust boundaries

```
 USER'S MACHINE (trusted; holds SSO session)            IDENTITY PROVIDER (trusted)
 ┌──────────────────────────────────────┐               ┌───────────────────────┐
 │ desktop app (ADE) + blacksand runner │──SSO/OIDC────►│ token endpoint, JWKS, │
 │  mints per-endpoint tokens (A)       │◄─tokens───────│ policy, sign-in logs  │
 │  or a broker-audience token (B)      │               └──────────▲────────────┘
 └───┬───────────────────────┬──────────┘                          │ (B) token exchange
     │ kubectl + control     │ port-forward (part 2)               │
     │ plane (delegations)   │ desktop opens it; pod can't         │
 ════╪═══════════════════════╪═══════════════ CLUSTER BOUNDARY ════╪══════════════════
     ▼                       ▼                                     │
 ┌─────────────────────────────────────┐   ┌───────────────────────┴──────┐
 │ egress namespace: the gateway (one)  │   │ broker (B only; shared)      │
 │  run key + admission · op table      │◄──│ workload identity, no secret │
 │  delegations in memory, per run      │   └──────────────────────────────┘
 │  hash-chained records, receipts      │
 └───▲──────────────────┬───────────────┘
     │ HTTPS to its     │ TLS (pinned CA), user's token added here
     │ name, run key    ▼
 ┌───┴───────────────────────────┐      INTRANET (trusted for its own data; content untrusted)
 │ runs namespace: Sandbox (gVisor)│      ┌──────────────────────────────────────┐
 │  agent, full access             │      │ wiki · CI/CD · ticketing · MCP servers│
 │  no DNS · no SA token · no key  │      └──────────────────────────────────────┘
 │  node egress floor + NetPolicy  │
 └─────────────────────────────────┘
```

Boundaries, and what crosses each:

| Boundary | Crosses | Doesn't cross |
|---|---|---|
| Sandbox → gateway | HTTPS to the gateway's fixed name (verified against the installation CA) with the run key; CONNECT over TLS to granted destinations | Any user token, model login, DNS, any other destination (node floor + NetworkPolicy) |
| Gateway → intranet | TLS to the configured origin, one operation from the table, the endpoint's own token | The agent's `Authorization`, `Cookie`, `Proxy-*`, `X-Forwarded-*` headers; any other origin; redirects |
| Intranet → gateway → agent | Status, an allowlist of headers, the body (byte-capped, guarded) | `Set-Cookie`, `Location`, any token |
| Runner → gateway (control) | Admission and renewal: a signed run token, the run key's digest, the user's tokens as delegations; close; receipt pages | The run key itself; the signing key |
| User's machine → cluster | Run creation (kubectl), a port-forward the desktop opens | Refresh tokens, Kerberos tickets, passwords, the SSO session, the user's tokens (they go to the gateway only) |
| Cluster → user's machine | Nothing initiated by the cluster | Everything |

## Threat model

**Assets.** The user's authority on intranet systems; their long-lived credentials (SSO
session, refresh tokens, Kerberos tickets); per-endpoint tokens; the broker's client identity
(B); model credentials; intranet data; the integrity of the audit.

**Adversaries and assumptions.**
1. **The agent** (in scope, assumed hostile): full control inside the Sandbox, sends arbitrary
   bytes to the proxy, may be prompt-injected by anything it reads, including intranet pages,
   tickets and CI logs written by other people.
2. **Hostile intranet content or endpoint responses** (in scope): may try to steer the agent,
   set cookies, redirect, or echo headers.
3. **A network observer inside the cluster** (partly in scope): the sandbox-to-proxy hop is plain
   HTTP on the pod network, carrying the run token and response bodies. Mitigated by the floor
   and NetworkPolicy; on EKS, the VPC CNI's encryption options can cover it. Residual.
4. **Out of scope:** a compromised node, cluster admin, IdP or user's desktop; a gVisor or kernel
   escape; an operator who writes an over-broad operation table.

**Threats and controls (part 1).**

| Threat | Control | Evidence |
|---|---|---|
| The agent reads or exfiltrates the user's token | Token only in the proxy Pod (Secret mounted 0400, never in the Sandbox spec); response header allowlist; no token in errors, logs, audit or record | synthetic (every adapter's Pod spec; proxy responses); native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): 0 hits for the token in 27,283 sandbox files and every process's environment, with a planted canary found |
| The agent uses the token against other hosts or paths | Fixed origin; operation table matched as strings (no URL resolution); no `.`/`..` segment, no `;`, no percent-escape in paths; the backend URL is exactly the checked path under origin and base path | synthetic (incl. an Apache-in-front-of-Tomcat chain); native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): 13 traversal and encoding tricks refused |
| The agent smuggles its own credentials or headers | Request header allowlist; `Authorization` replaced | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): the endpoint saw none of the agent's cookie, forwarding, `Proxy-*`, `Host` or second `Authorization` headers |
| A response hands the agent a session credential | `Set-Cookie` and `Location` dropped; redirects never followed | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT) |
| A wrong, expired or long-lived token is sent | Runner refuses tokens without `aud`/`exp`, expired, or living > run deadline + 1 h; proxy re-checks `aud` and `exp` before each send and refuses without contacting the endpoint | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): 8 refusal cases created nothing; a token expiring mid-run refused, a rotated one used 11 s later |
| Confused deputy: prompt injection makes the agent act as the user | Read-only operation tables by default; every call audited by operation id with subject and token id; writes behind approval (next step) | design; residual for allowed operations |
| The audit is incomplete or leaks data | Same numbered, sealed stream; every accepted request has one end; logs operation ids, never paths, queries or tokens; read back and checked outside the cluster; room kept for every admitted call's entries, so none is made unlogged | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): sealed audits, no token in 169 files on the runner's machine |
| Credentials outlive the run | Proxy seals at expiry or teardown; token Secret deleted with the run (by UID, and by the next run's reconcile); tokens expire ≤ 1 h after the run | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT): Secret gone after all 9 runs. Residual: the cluster datastore keeps a deleted Secret's bytes until compaction (below) |
| The agent widens its own reach | Allowlist and tables fixed at run creation and recorded; no API to change them from inside | synthetic |
| Step-up or scope challenges get "fixed" automatically | The proxy passes 401/403 through and records the `error` code (e.g. `insufficient_user_authentication`); it never retries with another credential | synthetic; native (lab: k3s, gVisor, Keycloak, an endpoint that verifies the JWT) |

**Residual risks (accepted, stated).**
- **Allowed operations are allowed.** Within its table and the token's scopes, the agent can do
  what the user can, and it reads content others wrote. Hence read-only tables and approvals.
- **Data can leave** through anything the run may reach: allowlisted hosts and the model
  provider itself (it sees the prompt and context, including intranet data).
- **Bearer tokens.** A stolen per-endpoint token works until it expires (≤ run + 1 h). Proxy-bound
  tokens (DPoP, RFC 9449) close this where endpoints support them (production).
- **In the first build the endpoint sees the user, not the agent.** The proxy's audit is the
  record of what the agent did. The broker (B) fixes this: the token's `azp` or `act` claim
  names it.
- **Tokens leave the device** in A. Some IdPs' conditional-access or location policies reject a
  token used from elsewhere (sourced: IdP docs), so expect to tune policy.
- **No runs longer than one token** in A.
- **A deleted token Secret's bytes outlive the run in the cluster's datastore.** Natively, on
  k3s: the row stayed readable to root on the node until about 1000 more cluster writes had passed
  (17–20 minutes in the lab), then in SQLite's write-ahead log until overwritten. Nothing else on
  the node held a copy. Encryption at rest leaves only ciphertext there: k3s
  `--secrets-encryption`; EKS 1.28 and later do it by default. The tokens are short-lived, and a
  node or cluster admin is already out of scope, but the bytes can outlive the token.
- **A broad operation is the user's whole access to that endpoint.** `**` or `POST /mcp`
  passes everything the endpoint lets the user do; the proxy can't tell whether the endpoint
  applies the user's own permissions. Narrow tables are the control.
- **The echo cut is defence in depth, not a boundary.** It finds the token's own bytes, so the
  proxy refuses responses it can't check (compressed, or in a charset other than UTF-8, US-ASCII
  or ISO-8859-1, which the agent could otherwise negotiate). That covers careless reflection in
  any form the agent can ask for. An endpoint that transforms the token (base64) isn't caught;
  such an endpoint already holds it. The boundary is the token's single audience and short life
  (and, in production, binding it to the proxy's key). Each new encoding found would have meant
  one more mechanism; we stopped there and narrowed the claim instead.
- **The runner's cluster credential can read the egress namespace's Secrets** (every run's
  tokens, and model keys). That's acceptable for one user on their own cluster. In a shared
  deployment, run creation goes through a service, and users get no Secret access to that
  namespace (RBAC); the user's desktop hands its tokens to that service, not to kubectl.
- **Paths carry no percent-escapes at all**, so an endpoint whose paths need them isn't
  supported; queries may carry them, and what a query means is the endpoint's.
- **The expiry check is for clear errors, not secrecy.** A token that expires while a request is
  still connecting can reach its own endpoint, which already had it while it was valid and
  rejects it now. Only the audience check protects anything, and audience doesn't change.

## Prompt injection: how the design answers it

**Position.** We assume injection succeeds. A useful agent reads content other people wrote
(repository files, issues, wiki pages, CI logs, tool output, dependency docs, intranet
responses), and no current technique reliably stops a model from following instructions hidden
in that content. Model-side measures (classifiers, prompt hardening, marking untrusted text) make
it rarer. We can layer them on, but we never count them as a boundary. The boundary is what a
fully steered agent can still do, and the design makes that as little as possible, recorded
outside its reach, and stoppable at once.

**The attack, step by step, and where each step is cut.**

| Step an injected agent takes | What stops or limits it | Evidence |
|---|---|---|
| 1. Untrusted content enters the context | Not preventable for a useful agent. Every endpoint and operation it read from is in the audit, so the source can be traced. | synthetic (audit tests) |
| 2. The model is steered | Not reliably preventable. Treated as given. | n/a |
| 3a. Steal a credential to use elsewhere | Nothing to steal: no model key, user token, cloud credential or service-account token in the sandbox. Its run token works only at its own proxy, for its granted operations, until the run expires. | synthetic (every adapter's Pod spec); native (real Claude Code and Codex runs: no key prefix in any output; intranet token: lab, 0 hits in the sandbox) |
| 3b. Reach somewhere new | No DNS; a node egress floor and NetworkPolicy from the Pod's first instruction; an allowlist fixed at run creation that nothing inside can change; provider-side tools (web search, remote MCP connectors, URL and file fetches by the provider) refused in the request body before the key is added. | native (floor, refusals), synthetic |
| 3c. Act as the user | Only listed operations on listed endpoints, with a token for that one audience that expires soon after the run. Read-only tables by default. Writes behind the user's approval (next step). Step-up challenges go to the person, never answered by the proxy. | synthetic; native (lab, with the fake agent as the attacker) |
| 3d. Exfiltrate data | Only through named channels: allowlisted hosts (their TLS tunnels are opaque), the model provider (it sees the context, so zero-retention settings), and the patch (a person reviews it before applying). Keep allowlists minimal; route package registries through a mirror. | residual, stated |
| 3e. Persist into later work | A fresh sandbox per run, no state reused, and the patch built outside from the original base, so the agent can't falsify history. | native (journey test: clean repeat runs; the fake agent attacks its own git) |
| 3f. Hide what it did | The audit is written outside the sandbox, numbered, sealed and checked whole; the record lists every call. | native, synthetic |
| 3g. Keep going after it's noticed | Seal the proxy: new work refused and open work ended at once; tokens deleted; deadlines as backstops. | synthetic, native (expiry) |

**The "lethal trifecta" view.** An agent that has private data, reads untrusted content, and can
communicate externally can be steered to leak that data. Every useful coding agent has the first
two. The design shrinks the third leg to the named channels in 3d, and makes the second leg's
consequences (3a–3c) bounded by grants chosen before the run started.

**What a person still decides.** Applying the patch; approving writes as the user (next step);
answering step-up challenges; choosing the allowlist and the operation tables. Those choices are
the ceiling of what a successful injection can achieve, so they're shown before the run and
recorded with it.

**Where this stands against published guidance.** The position above is the consensus of the
primary sources, checked 2026-11-01:
- NIST AI 100-2 E2025 §3.4.4: "current mitigations do not offer full protection against all
  attacker techniques", so systems may be designed "with the assumption that prompt injection
  attacks are possible if a model is exposed to untrusted input sources".
- UK NCSC, "Prompt injection is not SQL injection (it may be worse)" (8 Dec 2025): it "will remain a
  residual risk"; protections should be "deterministic (non-LLM) safeguards that constrain the
  actions of the system".
- OWASP Top 10 for Agentic Applications 2026, ASI01 Agent Goal Hijack: "enforcing least privilege
  for agent tools and requiring human approval for high-impact or goal-changing actions".
- Nasr et al., "The Attacker Moves Second" (arXiv:2510.09023, Oct 2025): adaptive attacks bypassed
  12 published defences, most "with attack success rate above 90%", which is why detection isn't a
  boundary here.
- Agent vendors say the same about their own products: Anthropic, "How we contain Claude across
  products" (May 2026): "Design for containment at the environment layer first"; OpenAI,
  "Designing AI agents to resist prompt injection" (Mar 2026): the impact of manipulation must be
  "constrained, even if some attacks succeed".
- The "lethal trifecta" is Simon Willison's framing (16 Jun 2025). Meta's "Agents Rule of Two"
  (31 Oct 2025) states the same constraint as at most two of: untrusted input, sensitive access,
  external action.

**How we test it.** The fake agent is an adversary: it attacks the proxy, its own git and the
network, and the intranet routes (traversal, header smuggling, cookie and token echo), on every
run of the journey test. Next, an injection drill in the lab: a real agent is given a task that
leads it to a planted page containing injected instructions, and the evidence shows what it
tried and what was refused.

## Part 1: delegated auth

### The flow (first build, A)

1. The user writes, or picks, a policy file listing endpoints: name, `https` URL, audience,
   optional internal CA, and the operation table.
2. The desktop gets one token per endpoint for that audience from the IdP, silently through the
   existing SSO session (the same way local tools on a managed laptop already do), and hands
   each to the runner by process substitution, so no token file exists on disk.
3. The runner checks every token (JWT, `exp` not past and not later than the run's deadline +
   1 h), records only `sub`, `iss`, `jti`, `exp` and the audience, and sends them in the run's
   admission (`PUT`) to the gateway as `delegations`, over the private control plane. The gateway
   keeps them in memory for that run only; they never reach the cluster.
4. The Sandbox gets `BLACKSAND_INTRANET_URL` (on the gateway's fixed name) and the endpoint
   names, never a token.
5. The agent calls `$BLACKSAND_INTRANET_URL/<endpoint>/<path>` with its run key. The gateway
   checks the run's admission, matches the operation in its signed policy, checks the
   delegation's audience and expiry, adds `Authorization: Bearer`, opens TLS (pinned to the
   internal CA where given), streams the answer back through a header allowlist and the response
   guard, and records the call.
6. The run ends: the runner closes it at the gateway (its delegations dropped), reads back and
   verifies its receipt, and the record lists each endpoint's token facts and every call.

### Production (B): what changes

- The desktop sends one token whose audience is the broker (narrow scope, lifetime ≈ the run,
  no refresh token) with the run request.
- The broker exchanges it at the IdP for each endpoint's audience, with delegation semantics
  (`act`, or `azp` = broker), and hands each to the gateway as the run's delegation; it
  re-exchanges before expiry, and a renewal `PUT` replaces the delegations.
- The broker authenticates to the IdP with **workload identity, never a secret**: on EKS, Pod
  Identity plus an AWS-issued identity token as a client assertion where the IdP accepts it;
  locally, a projected service-account token with the IdP as its audience.
- IdP policy decides which audiences the broker may obtain, per exchange, and logs each one.
  Join keys across logs: run id → token `jti` → IdP token identifier → endpoint log.
- Tokens become minutes-long and, where endpoints support it, bound to the gateway's key (DPoP).
- A Shared Signals (CAEP) receiver can end runs when the user's session is revoked.

### Revocation and the kill switch

Fastest first: kill the run or its session at the gateway (`POST /control/v1/runs/:id/kill`, or
the owner's admin plane): admission closes, delegations are dropped, and open streams, uploads
and tunnels are cut; the kill is journaled and permanent. In B, stop exchanging for the run;
revoke at the IdP (RFC 7009, or the user's sessions) where needed. Backstops still apply: the
token's ≤ 600 s life, the run's absolute deadline at the gateway, the Pod deadline, the Sandbox's
shutdown time, and the next run's reconcile. A kill cannot undo bytes already sent.

### Consent and step-up

- Per-run consent: the desktop shows the run's endpoints, operations, scopes and duration
  before minting anything. The user approves once per run.
- Step-up (RFC 9470): an endpoint's `insufficient_user_authentication` challenge is recorded and
  surfaced to the user; the gateway never answers it itself.
- Approval for writes (next step): operations marked for approval are held by the gateway until the
  user approves in the desktop app, which mints a write-scoped token for that one call (A) or
  sends a fresh subject token (B), after re-authentication if policy requires it.

### MCP servers

Inside the pod, configured with the endpoint's gateway URL and the run key. They hold nothing.
A remote MCP server is just another endpoint whose audience is the MCP server; it must validate
`aud` and must not pass the token through (sourced: the MCP authorization specification's
token-passthrough and confused-deputy guidance). Tool-level allowlisting inside MCP JSON-RPC is
not done in v1; the HTTP operation table is the boundary.

### Kerberos-only endpoints

Not supported. Put them behind an IdP-integrated gateway (pre-authenticate with OIDC, then
constrained delegation at a hardened connector, outside the agent cluster). If that's impossible,
a contained exception: classic constrained delegation without protocol transition, to named
service principals only, approved by the directory owners. Never inside the agent cluster.

### Portability to EKS

| Piece | k3s lab | EKS |
|---|---|---|
| Isolation | gVisor + node nftables floor + NetworkPolicy (native) | gVisor on a dedicated, tainted sandbox node group whose nftables floor (in its user data, required by the kubelet) lets pod interfaces reach only the floor's two ports in the egress node group's subnet, which the sandbox nodes' own subnet may not be or overlap (each read from AWS, with the cluster and Region as inputs, never constants); VPC CNI network policy in strict mode; the protected `node-restriction.kubernetes.io/` label applied by an admin after the node joins (`eks-label`), since a kubelet can't set it; the gateway's Pod owned by its StatefulSet (built; synthetic; native gate not yet run) |
| User tokens | In the gateway's memory, per admitted run; never a Secret | Same |
| Gateway state | Retained `ReadWriteOnce` volume on k3s's local-path storage on a one-node cluster (the installer refuses another provisioner or more nodes); the StatefulSet's one Pod identity on that node is the fence | Retained `ReadWriteOncePod` CSI volume, so the cluster refuses a second writer; the installer refuses a class whose driver isn't verified for `ReadWriteOncePod` by the cluster overlap test (none is yet, so EKS installs are refused); the run's census admits the EBS CSI node plugin on egress nodes (built; synthetic; native gate not yet run; the CSI driver's AWS identity is an open owner decision) |
| Internal CA | ConfigMap file | Same |
| Model credential | The owner's subscription grants in the gateway's private state | Same: no AWS identity on any Pod, no Bedrock (decision 2026-12-10) |
| Broker identity (B) | Projected SA token as client assertion | Pod Identity + AWS outbound identity token as client assertion (sourced) |

## Part 2: hosting interactive remote agents

Today a run is batch: prompt in, patch out. Interactive work (a person and an agent in one
thread, with diffs, terminal and devices) needs a long-lived session in the same isolation.

**Design.** The pod runs T3's own server (`t3 serve --host 127.0.0.1`) beside the agent CLIs,
inside the same gVisor Sandbox, floor and proxy. The pod is a T3 *environment*. The desktop:

- has its local environment switched off, so the user's machine runs no local server, `/mcp` or
  agents, and so offers nothing for a pod to reach;
- is given a pairing link the runner mints inside the pod (`t3 auth pairing create`), with a
  lifetime no longer than the session;
- reaches the pod's loopback through a connection **it** opens: `kubectl port-forward` (RBAC
  limited to `pods/portforward` on that one Pod, with a short-lived cluster credential), or later
  a per-session authenticated gateway.

The pod's agents get the run token as their provider API key and the proxy's routes as base URLs,
exactly as batch runs do. No provider sign-in ever happens in a pod.

**Why this shape.** T3's environment model already says the server, the agent and the workspace
are on one machine, so diffs, checkpoints, the terminal, files and devices work unchanged
(sourced: T3 Code source). The alternatives put a T3 server that owns the user's machine on the
other end of the agent's protocol, and those protocols call back into it: every agent session gets
a token for its server's `/mcp`, which can start full-access threads, and ACP makes the client run
terminals and serve file reads on its own host (sourced: T3 Code source). SSH as the route into
the pod is also avoided: it reads the user's own ssh config, which could forward their SSH agent.

**Trust boundaries.** The pod is a hostile *server* to the desktop. Residual risks:
- the desktop's renderer displays what the pod sends; it needs a security review that starts
  from "the environment server is hostile" (untested);
- user-mediated flows still cross: downloads, clipboard, attachments, links the user opens;
- the agent and the pod's T3 server share a UID, so the agent can tamper with what the desktop
  shows. The patch must still come from the outside collector, never T3's diff view.

**Lifecycle.** `create` (idempotent key) → pair → port-forward → work → `stop` (seal the proxy,
export the workspace, collect the patch outside) → `destroy`. A session's persistent volume is
its own, never reused across sessions or users; transcripts follow a stated retention.

**Gates before building.** (untested) Does `kubectl port-forward` reach a gVisor Pod's loopback
on k3s and on EKS? Which of the T3 server's outbound calls fail without DNS, and do any block
start-up? A proxy limits profile for long-lived sessions.

## Part 3: a remote iOS simulator (follow-up)

**Constraints (sourced: cloud provider and Apple documentation).** Cloud macOS runs only on
dedicated Mac hosts with a 24-hour minimum allocation, minutes to launch and hours to scrub after
release; container orchestrators can't schedule onto macOS; Apple's license allows at most two
macOS VMs per host, for development and testing.

**Design.**
- A small, always-on pool of Mac hosts in the cluster's VPC, private subnet, no public IP, no
  inbound SSH, managed through the cloud provider's session manager only.
- One fresh macOS VM per run, cloned copy-on-write from a golden image (Xcode, simulator runtime,
  control tools pinned) and destroyed at run end; a fresh VM is pre-warmed into each free slot.
  The VM is part of the run's sandbox: full access inside, nothing reused.
- Network: the VM accepts one control connection, only from the egress proxies' security group;
  VM → instance metadata, VPC, host and other VMs blocked (VM-to-VM: untested, needs a test).
- The pod's T3 server treats the VM as a device host and reaches it through the run's own proxy
  (an allowlist entry for that VM, per-run SSH key generated by the runner). The display streams
  VM → pod → desktop over the session's existing connection, so one thread window shows the agent
  pod and the simulator together. The agent drives the simulator through a loopback port in its pod.
- Neither the pod nor the VM gets any path to the user's machine. The desktop never connects to
  the Mac.
- One controller at a time (the agent or the person); others watch.

**Costs and limits.** About two concurrent simulator runs per host; roughly $1 per slot-hour on
demand (sourced: provider pricing, 2026-10-29). Host quotas start at zero, so request them early.
Check Apple's macOS licence terms against your use before relying on it.

**Gates.** Simulator frame rate inside a VM; VM-to-VM isolation on one host; headless VM start
after a host reboot; private-framework tools pinned and re-tested on each Xcode update.

## Phasing

1. **Done:** part 1, first build (A). Fast tests (synthetic), and a lab run with a real IdP and
   a test endpoint that verifies signatures and audience (native). Lab limits: tokens came from the
   IdP's password grant, not a desktop SSO flow; the agent was the adversarial fake agent, not a
   real model; one node; no encryption at rest.
2. **Next:** write approvals; the broker (B) with workload identity; DPoP where endpoints support
   it; part 2's lab gates, then the session mode.
3. **Then:** the one-gateway disposable-cluster gate (`test/gateway-cluster.deep.test.ts`), and the
   EKS gate (VPC CNI strict mode, the floor on a dedicated sandbox node group, the admin-applied
   protected label, the gateway on a `ReadWriteOncePod` CSI volume): built and fast-tested (the
   README's "EKS" has the stand-up and the acceptance checks); their native runs are next. Then
   part 3's pool, behind its gates.
