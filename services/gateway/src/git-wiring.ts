// Wiring for Git custody (addendum v2 §4): the private store directory inside the gateway's state, the policy's Apps, the mint call
// through the checked transport (pinned API origin, public address rules, no redirect, retry or ambient proxy), and the audit lines.
// Kept apart from `git-custody.ts` so the owner's custody choice stays a change to that one file.

import fs from "node:fs";
import path from "node:path";

import type { FsOps } from "./atomic.ts";
import type { Gateway } from "./context.ts";
import { AppMintCustody, type GitApp, type GitCustody, type MintPost } from "./git-custody.ts";
import type { GitConfig } from "./policy.ts";
import { exchange, readAll } from "./upstream.ts";

const MINT_REPLY_BYTES = 65_536;

/** The custody store: `<state>/git`, 0700, created on the first start with Git on (it holds only Git custody files). */
function storeDir(stateDir: string): string {
  const dir = path.join(stateDir, "git");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.platform !== "win32" && (st.mode & 0o777) !== 0o700)) throw new Error(`${dir} is not a 0700 directory`);
  return dir;
}

export function gitCustody(gw: Gateway, git: GitConfig, stateDir: string, post?: MintPost, fsOps?: FsOps): GitCustody {
  const apps = new Map<string, GitApp>([...git.apps].map(([label, a]) => [label, { appId: a.appId, installationId: a.installationId, apiOrigin: a.apiOrigin, refreshLeadSeconds: a.refreshLeadSeconds }]));
  const checkedPost: MintPost = async (url, headers, body, signal) => {
    const bytes = Buffer.from(body);
    const { response } = await exchange(url, {
      method: "POST", headers: { ...headers, host: url.host, "content-length": String(bytes.length), "accept-encoding": "identity" }, body: bytes,
      rules: gw.rules.public, resolve: gw.resolve, signal, ca: gw.upstreamCa ?? undefined, connectMs: gw.policy.capacity.connectMs, totalMs: 10_000,
    });
    const reply = await readAll(response, MINT_REPLY_BYTES, 10_000);
    return { status: response.statusCode ?? 502, body: reply ?? Buffer.alloc(MINT_REPLY_BYTES + 1) };
  };
  return new AppMintCustody({
    dir: storeDir(stateDir), apps, post: post ?? checkedPost, now: gw.now, ...(fsOps ? { fs: fsOps } : {}),
    // Import, deletion and every mint are audited; never a key or a token.
    audit: (e) => gw.runs.write({ kind: "credential", event: `git-${e.event}`, label: e.label, generation: e.generation, result: e.result, ...(e.repo ? { repo: e.repo } : {}), ...(e.permission ? { permission: e.permission } : {}), ...(e.status === undefined ? {} : { status: e.status }) }, false),
  });
}
