// The `git` policy block (addendum v2 §4): Apps by label with pinned origins, reviewed repositories bound exactly to their App's
// Git origin, repository grants only for catalogued repositories, ref-safe prefixes, and both forge authorities protected.
// Breaks if a repository origin can differ from `<gitOrigin>/<owner>/<name>.git`, a key is not canonical, a date is missing, an
// origin is unlisted, a grant names an unconfigured repository, or a tunnel grant can reach the forge.

import assert from "node:assert/strict";
import { test } from "node:test";

import { validatePolicy } from "../src/policy.ts";
import { LOAD, examplePolicy, type RawPolicy } from "./fixture.ts";

function gitPolicy(change: (p: RawPolicy) => void = () => {}): RawPolicy {
  const p = examplePolicy();
  p.git = {
    apps: { pilot: { appId: 21, installationId: 42, apiOrigin: "https://api.forge.example", gitOrigin: "https://forge.example", refreshLeadSeconds: 60 } },
    repositories: { "gh/team/demo": { id: 17, origin: "https://forge.example/team/demo.git", reviewed: "2026-12-13", label: "pilot", maxPushBytes: 16777216 } },
    limits: { responseBytes: 1048576, idleMs: 30000, totalMs: 120000 },
  };
  p.network.destinations.push({ host: "api.forge.example", port: 443 }, { host: "forge.example", port: 443 });
  p.principals.lab.grants.repos = { "gh/team/demo": "write" };
  change(p);
  return p;
}

test("git policy: loads and catalogues the reviewed repository", () => {
  const policy = validatePolicy(gitPolicy(), LOAD);
  assert.deepEqual([...policy.repositories], ["gh/team/demo"]);
  assert.equal(policy.git!.repositories.get("gh/team/demo")!.fullName, "team/demo");
});

test("git policy refusals", () => {
  const refused = (change: (p: RawPolicy) => void, why: RegExp) => assert.throws(() => validatePolicy(gitPolicy(change), LOAD), why);
  refused((p) => (p.git.repositories["gh/team/demo"].origin = "https://forge.example/team/other.git"), /must be exactly https:\/\/forge\.example\/team\/demo\.git/);
  refused((p) => (p.git.repositories["gh/Team/demo"] = p.git.repositories["gh/team/demo"], delete p.git.repositories["gh/team/demo"]), /key must be <forge>\/<owner>\/<name>/);
  refused((p) => delete p.git.repositories["gh/team/demo"].reviewed, /reviewed/);
  refused((p) => (p.git.repositories["gh/team/demo"].label = "other"), /names no App/);
  refused((p) => (p.git.apps.pilot.gitOrigin = "https://forge.example/"), /no trailing slash/);
  refused((p) => (p.git.apps.pilot.apiOrigin = "http://api.forge.example"), /https/);
  refused((p) => (p.network.destinations = p.network.destinations.filter((d: { host: string }) => d.host !== "forge.example")), /forge\.example:443 is not in network\.destinations/);
  refused((p) => (p.git.apps.pilot.refreshLeadSeconds = 3600), /under an hour/);
  refused((p) => (p.principals.lab.grants.repos = { "gh/team/other": "read" }), /not a configured Git repository/);
  refused((p) => (p.principals.lab.prefix = "lab:"), /ref-safe/);
  refused((p) => (p.principals.lab.grants.egress = [{ host: "forge.example", port: 443, private: false }]), /protected destination/);
  refused((p) => (p.git = null), /not a configured Git repository/);
});
