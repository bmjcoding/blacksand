// The signer's script (ci/signer/sign.sh), run for real against throwaway git
// remotes, with `aws` and `curl` replaced on PATH by fakes that serve the
// bucket, the parameters and the App token from files. It publishes a checked
// pin as one evaluator-signed, pin-only, fast-forward commit, and refuses a
// wrong repository, a wrong branch, a main that moved, a tree that changes
// nothing but the pin's own text, a channel that isn't allowed, a missing,
// wrong or older tag, and a publish switch that isn't literally true. It only
// ever pushes fast-forward: when main moves between its check and its push, the
// push fails and main keeps the other commit. Whatever happens, it sets its own
// group to 0. A commit that moves the provider CLIs waits until every listed
// machine has reported a commit with the verifiers' `providers` change; no other
// commit waits on the reports. Deep: real git, ssh-keygen and openssl.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { GIT_ENV, cleanup, git, key, repository, scratch, signersLine } from "../test/fixtures.ts";

after(cleanup);

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "sign.sh");
const PIN = "tooling/blacksand-t3/pin.json";
const OLD = "v0.1.9-nightly.20261110.4478";
const NEW = "v0.1.9-nightly.20261111.4490";
const entry = (ref: string, sha: string) => ({ ref, sha, evaluatedAt: "2026-11-11T00:00:00.000Z", leftOut: [] });
const pin = (ref: string, sha: string, more: { channels?: Record<string, unknown>; deviceTools?: string[]; nightly?: Record<string, unknown>; top?: Record<string, unknown> } = {}) =>
  `${JSON.stringify({ version: 1, channels: { nightly: { ...entry(ref, sha), ...more.nightly }, ...more.channels }, deviceTools: more.deviceTools ?? [], ...more.top }, null, 2)}\n`;

const FAKE_AWS = `#!/usr/bin/env bash
# A fake AWS CLI for tests: the bucket is $FAKE/bucket, parameters are $FAKE/params.
set -euo pipefail
echo "aws $*" >> "$FAKE/calls"
args=(); for a in "$@"; do [ "$a" = --only-show-errors ] || args+=("$a"); done
set -- "\${args[@]}"
key() { printf '%s' "\${1#s3://example-ci-bucket/}"; }
case "$1 $2" in
  "ssm get-parameter")
    name=$4; file="$FAKE/params/\${name//\\//_}"
    [ -f "$file" ] || { echo "ParameterNotFound" >&2; exit 254; }
    if [ -n "\${FAKE_RACE:-}" ] && [ "$name" = /ci/signer/signing-key ]; then bash -c "$FAKE_RACE"; fi
    if [ "\${FAKE_STALL:-}" = "$name" ]; then exec sleep 62; fi
    jq -Rs . < "$file" ;;
  "s3 cp")
    if [ "$3" = - ]; then mkdir -p "$(dirname "$FAKE/bucket/$(key "$4")")"; cat > "$FAKE/bucket/$(key "$4")"
    else src="$FAKE/bucket/$(key "$3")"; [ -f "$src" ] || exit 1; cp "$src" "$4"; fi ;;
  "s3 rm") rm -f "$FAKE/bucket/$(key "$3")" ;;
  "s3api get-object")
    # --bucket B --key K --range bytes=0-N OUTFILE: at most N+1 bytes, as S3 serves a range; each read is logged.
    obj=""; range=""; out=""
    shift 2
    while [ $# -gt 0 ]; do case "$1" in --bucket) shift 2 ;; --key) obj=$2; shift 2 ;; --range) range=$2; shift 2 ;; *) out=$1; shift ;; esac; done
    src="$FAKE/bucket/$obj"; [ -f "$src" ] || { echo "NoSuchKey" >&2; exit 254; }
    [[ "$range" =~ ^bytes=0-([0-9]+)$ ]] || { echo "no range" >&2; exit 1; }
    head -c "$(( BASH_REMATCH[1] + 1 ))" "$src" > "$out"
    echo "$obj $(wc -c < "$out" | tr -d ' ')" >> "$FAKE/reads"
    echo '{}' ;;
  "autoscaling set-desired-capacity") echo "$4 $6" >> "$FAKE/groups" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
# A fake GitHub API for the App token: it checks the JWT's shape and hands out a token.
echo "curl $*" >> "$FAKE/calls"
url="\${*: -1}"
case "$url" in
  */repos/owner/fixture/installation) echo '{"id": 7}' ;;
  */app/installations/7/access_tokens) cat > "$FAKE/token-request"; echo '{"token": "synthetic-installation-token"}' ;;
  */installation/token) echo revoked >> "$FAKE/revoked" ;;
  *) exit 22 ;;
esac
`;

function world() {
  const dir = scratch("signer");
  const fake = path.join(dir, "fake");
  for (const sub of ["bin", "bucket", "params"]) fs.mkdirSync(path.join(fake, sub), { recursive: true });
  fs.writeFileSync(path.join(fake, "bin", "aws"), FAKE_AWS, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, "bin", "curl"), FAKE_CURL, { mode: 0o755 });
  const owner = key(dir, "owner");
  const evaluator = key(dir, "evaluator");
  const appKey = path.join(dir, "app.pem");
  assert.equal(spawnSync("openssl", ["genrsa", "-out", appKey, "2048"], { timeout: 30_000 }).status, 0);

  const upstream = repository(path.join(dir, "upstream"));
  const oldRelease = upstream.commit({ "a.txt": "1\n" }, null, "old");
  git(upstream.dir, ["tag", "-a", "-m", OLD, OLD]);
  const newRelease = upstream.commit({ "a.txt": "2\n" }, null, "new");
  git(upstream.dir, ["tag", "-a", "-m", NEW, NEW]);

  const work = repository(path.join(dir, "work"));
  const first = work.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n${signersLine("blacksand-evaluator", evaluator)}\n`, [PIN]: pin(OLD, oldRelease), ".gitattributes": `${PIN} filter=trap\n` }, owner, "first");
  const remote = path.join(dir, "remote.git");
  git(dir, ["clone", "-q", "--bare", work.dir, remote]);
  const main = () => git(remote, ["rev-parse", "refs/heads/main"]);

  const params: Record<string, string> = { "/ci/signer/signing-key": fs.readFileSync(evaluator.private, "utf8"), "/ci/signer/app-key": fs.readFileSync(appKey, "utf8"), "/ci/signer/app-client-id": "synthetic-client", "/ci/signer/publish": "true" };
  for (const [name, value] of Object.entries(params)) fs.writeFileSync(path.join(fake, "params", name.replace(/\//g, "_")), value);
  const config = {
    region: "zz-test-1",
    bucket: "example-ci-bucket",
    group: "signer-group",
    proposals: ["cloud/signer"],
    repository: { name: "fixture", url: `file://${remote}`, branch: "main" },
    upstream: `file://${upstream.dir}`,
    channels: ["nightly"],
    parameters: { signingKey: "/ci/signer/signing-key", appPrivateKey: "/ci/signer/app-key", appClientId: "/ci/signer/app-client-id", publish: "/ci/signer/publish" },
    app: { api: "https://api.example.invalid", repository: "owner/fixture" },
    // The machines that must report before a provider move: here, the first commit stands for the verifier change.
    machines: { prefix: "machines", names: ["desktop", "t3b-host"], providersSince: first } as { prefix: string; names: string[]; providersSince: string } | undefined,
  };
  const configFile = path.join(dir, "signer.json");
  const writeConfig = (over: Partial<typeof config> = {}) => fs.writeFileSync(configFile, JSON.stringify({ ...config, ...over }));
  writeConfig();

  /** Writes a proposal as a launcher would: proposal.json, and the check job's archive. */
  const propose = ({ repository = "fixture", ref = "refs/heads/main", pinText = pin(NEW, newRelease), mainSha = `${main()}\n`, channel = "nightly\n", extra = {} as Record<string, string> } = {}) => {
    const stage = path.join(dir, `stage-${Math.random().toString(16).slice(2)}`);
    const files = { "outputs/pin/pin.json": pinText, "outputs/pin/main-sha": mainSha, "outputs/pin/channel": channel, "result.json": '{"exit":0}', log: "", ...extra };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true });
      fs.writeFileSync(path.join(stage, name), text);
    }
    const bucket = path.join(fake, "bucket", "cloud", "signer");
    fs.mkdirSync(bucket, { recursive: true });
    assert.equal(spawnSync("tar", ["--format", "ustar", "-cf", path.join(bucket, "proposal.tar"), "-C", stage, ...Object.keys(files)], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status, 0);
    fs.writeFileSync(path.join(bucket, "proposal.json"), JSON.stringify({ repository, ref, commit: main(), key: "t20261111T0023Z" }));
  };

  const result = (ran: { status: number | null; stderr: string }) => {
    const outcomes = fs.existsSync(path.join(fake, "bucket", "signer", "outcomes")) ? fs.readdirSync(path.join(fake, "bucket", "signer", "outcomes")).map((name) => JSON.parse(fs.readFileSync(path.join(fake, "bucket", "signer", "outcomes", name), "utf8")) as Record<string, string>) : [];
    return { ...ran, outcome: outcomes.at(-1), groups: fs.existsSync(path.join(fake, "groups")) ? fs.readFileSync(path.join(fake, "groups"), "utf8") : "" };
  };
  const envOf = (env: Record<string, string>) => ({ PATH: `${path.join(fake, "bin")}:${process.env.PATH}`, HOME: dir, LANG: "C", FAKE: fake, ...env });
  /** One sign, within 60 s. A sign the limit kills wrote no outcome: that's a failure of its own, never a refusal. */
  const sign = (env: Record<string, string> = {}) => {
    const ran = spawnSync("bash", [SCRIPT, configFile], { env: envOf(env), encoding: "utf8", timeout: 60_000 });
    if (ran.error) throw new Error((ran.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `sign.sh timed out after 60 s and was killed, so it wrote no outcome: ${ran.stderr ?? ""}` : `sign.sh couldn't run: ${ran.error.message}`);
    return result(ran);
  };
  /** The same, without blocking this process: for a remote this process serves. */
  const signAsync = (env: Record<string, string> = {}) =>
    new Promise<ReturnType<typeof result>>((resolve) => {
      const child = spawn("bash", [SCRIPT, configFile], { env: envOf(env) });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (status) => resolve(result({ status, stderr })));
    });
  const setParam = (name: string, value: string | null) => {
    const file = path.join(fake, "params", name.replace(/\//g, "_"));
    if (value === null) fs.rmSync(file);
    else fs.writeFileSync(file, value);
  };
  /** A machine's report in the bucket, as that machine writes it (null: none); every listed machine runs `first` to start. */
  const machineReport = (name: string, text: string | null) => {
    const file = path.join(fake, "bucket", "machines", `${name}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, text);
  };
  const reportOf = (name: string, commit: string) => JSON.stringify({ version: 1, machine: name, commit, at: "2026-11-12T00:00:00Z" });
  for (const name of ["desktop", "t3b-host"]) machineReport(name, reportOf(name, first));
  /** Lands an unsigned commit on the remote's main with `pinText` (the pin main then has). */
  const landPin = (pinText: string) => {
    if (!git(work.dir, ["remote"]).includes("bare")) git(work.dir, ["remote", "add", "bare", remote]);
    work.commit({ [PIN]: pinText }, null, "main's pin");
    git(work.dir, ["push", "-q", "bare", "main"]);
  };
  return { dir, fake, remote, main, first, evaluator, oldRelease, newRelease, work, config, propose, sign, signAsync, setParam, writeConfig, landPin, machineReport, reportOf };
}

test("a checked proposal is published as one evaluator-signed, pin-only fast-forward, and the signer switches itself off", () => {
  const w = world();
  const before = w.main();
  w.propose({ extra: { "outputs/other.txt": "ignored\n" } });
  const ran = w.sign();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.outcome?.result, "published");
  const after = w.main();
  assert.notEqual(after, before);
  assert.equal(git(w.remote, ["rev-parse", `${after}^`]), before, "a fast-forward onto the checked commit");
  assert.equal(git(w.remote, ["diff-tree", "-r", "--name-only", before, after]), PIN);
  assert.equal(JSON.parse(git(w.remote, ["show", `${after}:${PIN}`])).channels.nightly.ref, NEW);
  assert.equal(git(w.remote, ["log", "-1", "--format=%s", after]), `Pin nightly to ${NEW}`);
  const signers = path.join(w.dir, "evaluator-signers");
  fs.writeFileSync(signers, `${signersLine("blacksand-evaluator", w.evaluator)}\n`);
  assert.equal(git(w.remote, ["-c", "gpg.ssh.program=ssh-keygen", "-c", `gpg.ssh.allowedSignersFile=${signers}`, "log", "-1", "--format=%G? %GS", after]), "G blacksand-evaluator");
  assert.equal(ran.groups, "signer-group 0\n");
  assert.ok(!fs.existsSync(path.join(w.fake, "bucket", "cloud", "signer", "proposal.json")), "the proposal is used up");
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.fake, "token-request"), "utf8")).permissions.contents, "write");
  assert.ok(fs.existsSync(path.join(w.fake, "revoked")), "the installation token is revoked");
  assert.doesNotMatch(fs.readFileSync(path.join(w.fake, "calls"), "utf8"), /synthetic-installation-token|BEGIN OPENSSH PRIVATE KEY/, "no credential on a command line");
});

const refusals: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
  ["a wrong repository", (w) => w.propose({ repository: "another" }), /is for another, not fixture/],
  ["a wrong branch", (w) => w.propose({ ref: "refs/heads/feature" }), /is for refs\/heads\/feature, not refs\/heads\/main/],
  ["a main that moved", (w) => w.propose({ mainSha: `${"0".repeat(40)}\n` }), /not the exact commit the check saw/],
  ["a checked SHA with more after it", (w) => w.propose({ mainSha: `${w.main()}\nref=evil\n` }), /not the exact commit the check saw/],
  ["a tree that changes nothing", (w) => w.propose({ pinText: pin(OLD, w.oldRelease) }), /isn't tooling\/blacksand-t3\/pin.json alone: nothing/],
  ["a channel that isn't allowed", (w) => w.propose({ channel: "stable\n" }), /channel stable isn't allowed/],
  ["a channel that isn't one", (w) => w.propose({ channel: "nightly; rm -rf /\n" }), /channel isn't one/],
  ["a tag upstream doesn't have", (w) => w.propose({ pinText: pin("v0.1.9-nightly.20261112.4500", w.newRelease) }), /upstream has no tag/],
  ["a tag naming another commit", (w) => w.propose({ pinText: pin(NEW, w.oldRelease) }), /not the pinned/],
  ["an older tag", (w) => {
    w.landPin(pin(NEW, w.newRelease));
    w.propose({ pinText: pin(OLD, w.oldRelease) });
  }, /isn't newer than main's/],
  ["a channel added beside the allowed one's move", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { channels: { stable: entry("v0.1.8", w.oldRelease) } }) }), /changes more than its nightly channel/],
  ["another channel moved back beside the allowed one's move", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { channels: { preview: entry("v0.1.9-preview.20261111.4490", w.newRelease) } }));
    w.propose({ pinText: pin(NEW, w.newRelease, { channels: { preview: entry("v0.1.9-preview.20261110.4478", w.oldRelease) } }) });
  }, /changes more than its nightly channel/],
  ["another channel dropped", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { channels: { preview: entry("v0.1.9-preview.20261111.4490", w.newRelease) } }));
    w.propose({ pinText: pin(NEW, w.newRelease) });
  }, /changes more than its nightly channel/],
  // The repository's own pin validation (src/trust/pin.ts validatePin), through check-pin.ts.
  ["an evaluatedAt that isn't a date", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { nightly: { evaluatedAt: "not a date" } }) }), /outside the evaluator's bounds: .*evaluatedAt must be a date/],
  ["a device tool approval that isn't name@version", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { deviceTools: ["not a tool"] }) }), /outside the evaluator's bounds: .*deviceTools must list name@version/],
  ["a dependency lock whose text isn't its SHA-256", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { deviceTools: ["synthetic-tool@1.0.0"], top: { deviceToolLocks: { "synthetic-tool@1.0.0": { sha256: "0".repeat(64), lock: "{}" } } } }) }), /outside the evaluator's bounds: .*lock doesn't match its sha256/],
  ["an unknown field in a channel", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { nightly: { extra: true } }) }), /outside the evaluator's bounds: .*unexpected keys/],
  ["a reviewed device tool dropped", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { deviceTools: ["synthetic-tool@1.0.0"] }));
    w.propose({ pinText: pin(NEW, w.newRelease) });
  }, /changes more than its nightly channel/],
  ["a pin that isn't a release tag", (w) => w.propose({ pinText: pin("main", w.newRelease) }), /not a release tag/],
  // The provider lane: a night that moves only provider CLIs keeps the channel exactly as main has it.
  ["the same tag with no provider moved", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
    w.propose({ pinText: pin(OLD, w.oldRelease, { nightly: { evaluatedAt: "2026-11-12T00:00:00.000Z" }, top: { providers: { "@openai/codex": "0.50.0" } } }) });
  }, /isn't newer than main's .*, and no provider CLI moved/],
  ["the channel's entry changed beside a provider move", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
    w.propose({ pinText: pin(OLD, w.oldRelease, { nightly: { leftOut: ["some-feature"] }, top: { providers: { "@openai/codex": "0.51.0" } } }) });
  }, /isn't newer than main's .*, and no provider CLI moved/],
  ["a provider moved back", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.51.0" } } }));
    w.propose({ pinText: pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }) });
  }, /outside the evaluator's bounds: moves @openai\/codex back from 0\.51\.0 to 0\.50\.0/],
  ["a provider's first pin", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
    w.propose({ pinText: pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0", "opencode-ai": "1.4.2" } } }) });
  }, /outside the evaluator's bounds: adds a provider pin for opencode-ai/],
  ["the providers section's first pin, beside a channel move", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }) }), /outside the evaluator's bounds: adds a providers section/],
  ["an empty providers section, beside a channel move", (w) => w.propose({ pinText: pin(NEW, w.newRelease, { top: { providers: {} } }) }), /outside the evaluator's bounds: adds a providers section; its first version needs a commit you sign/],
  ["a provider the pins don't know", (w) => {
    w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
    w.propose({ pinText: pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.51.0", "left-pad": "1.0.0" } } }) });
  }, /outside the evaluator's bounds: .*left-pad isn't a provider CLI/],
  ["two pin documents", (w) => w.propose({ pinText: pin(NEW, w.newRelease) + pin(NEW, w.newRelease) }), /not one pin document/],
];

for (const [name, setup, reason] of refusals) {
  test(`refuses ${name}`, () => {
    const w = world();
    setup(w);
    const before = w.main();
    const ran = w.sign();
    assert.notEqual(ran.status, 0);
    assert.equal(ran.outcome?.result, "refused");
    assert.match(ran.outcome?.reason ?? "", reason);
    assert.equal(w.main(), before, "main didn't move");
    assert.equal(ran.groups, "signer-group 0\n");
  });
}

test("the publish switch must be literally true", () => {
  for (const value of ["TRUE", "True", "true ", "true\n", " true", "1", "yes", "false", "", null]) {
    const w = world();
    w.setParam("/ci/signer/publish", value);
    w.propose();
    const before = w.main();
    const ran = w.sign();
    assert.equal(ran.outcome?.result, "refused", JSON.stringify(value));
    assert.match(ran.outcome?.reason ?? "", /publish switch isn't literally true/);
    assert.equal(w.main(), before);
    assert.ok(!fs.existsSync(path.join(w.fake, "token-request")), "no credential was even asked for");
  }
});

test("it only ever pushes fast-forward: when main moves after its check, the push fails and main keeps the other commit", () => {
  const w = world();
  w.propose();
  // While the signer reads its signing key, someone else lands a commit on main.
  const race = `cd ${JSON.stringify(w.work.dir)} && git -c core.hooksPath=/dev/null -c user.name=x -c user.email=x@example.invalid commit -q --allow-empty --no-gpg-sign -m racer && git push -q ${JSON.stringify(w.remote)} main`;
  git(w.work.dir, ["config", "user.name", "x"]);
  const ran = w.sign({ FAKE_RACE: race, GIT_CONFIG_GLOBAL: "/dev/null" });
  assert.equal(ran.outcome?.result, "refused");
  assert.match(ran.outcome?.reason ?? "", /push was refused/);
  assert.equal(git(w.remote, ["log", "-1", "--format=%s", "main"]), "racer");
  // And nothing in the script can force one.
  for (const line of fs.readFileSync(SCRIPT, "utf8").split("\n").filter((l) => /\bgit\b.*\bpush\b/.test(l))) {
    assert.doesNotMatch(line, /--force|\s-f\b|\+[0-9a-z$"]*:refs|--mirror|--delete/, line);
  }
});

test("with no proposal it does nothing but switch itself off", () => {
  const w = world();
  const before = w.main();
  const ran = w.sign();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.outcome, undefined);
  assert.equal(w.main(), before);
  assert.equal(ran.groups, "signer-group 0\n");
});

test("a night that moves only provider CLIs publishes as one pin-only commit naming them, the channel as main has it", () => {
  const w = world();
  w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0", "opencode-ai": "1.4.2" } } }));
  const before = w.main();
  w.propose({ pinText: pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.51.0", "opencode-ai": "1.4.2" } } }) });
  const ran = w.sign();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.outcome?.result, "published");
  const after = w.main();
  assert.equal(git(w.remote, ["rev-parse", `${after}^`]), before);
  assert.equal(git(w.remote, ["diff-tree", "-r", "--name-only", before, after]), PIN);
  assert.deepEqual(JSON.parse(git(w.remote, ["show", `${after}:${PIN}`])).providers, { "@openai/codex": "0.51.0", "opencode-ai": "1.4.2" });
  assert.equal(git(w.remote, ["log", "-1", "--format=%s", after]), "Pin provider CLIs: @openai/codex@0.51.0");
  // A channel move with providers moving beside it publishes too, under the channel's message.
  const w2 = world();
  w2.landPin(pin(OLD, w2.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
  w2.propose({ pinText: pin(NEW, w2.newRelease, { top: { providers: { "@openai/codex": "0.51.0" } } }) });
  const both = w2.sign();
  assert.equal(both.status, 0, both.stderr);
  assert.equal(git(w2.remote, ["log", "-1", "--format=%s", w2.main()]), `Pin nightly to ${NEW}`);
});

test("beside another, unchanged channel and its device tools, the nightly move still publishes", () => {
  const w = world();
  const preview = entry("v0.1.9-preview.20261111.4490", w.newRelease);
  w.landPin(pin(OLD, w.oldRelease, { channels: { preview }, deviceTools: ["synthetic-tool@1.0.0"] }));
  w.propose({ pinText: pin(NEW, w.newRelease, { channels: { preview }, deviceTools: ["synthetic-tool@1.0.0", "synthetic-tool@1.0.1"] }) });
  const ran = w.sign();
  assert.equal(ran.outcome?.result, "published", ran.stderr);
});

/** A git server over HTTP (git http-backend) that serves only requests carrying the installation token as Basic auth, as GitHub takes it. */
async function gitServer(root: string, token: string) {
  const want = `basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    seen.push(auth);
    if (auth.toLowerCase() !== want.toLowerCase()) return void res.writeHead(403).end("no");
    const url = new URL(req.url ?? "/", "http://fixture");
    const env = { ...GIT_ENV, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x-access-token", REMOTE_ADDR: "127.0.0.1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? "GET", CONTENT_TYPE: req.headers["content-type"] ?? "", HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "", GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") };
    const child = spawn("git", ["http-backend"], { env });
    req.pipe(child.stdin);
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("close", () => {
      const all = Buffer.concat(out);
      const split = all.indexOf("\r\n\r\n");
      const headers = all.subarray(0, split).toString().split("\r\n").map((line) => line.split(/:\s*/, 2) as [string, string]);
      const status = Number(headers.find(([name]) => name.toLowerCase() === "status")?.[1]?.split(" ")[0] ?? 200);
      res.writeHead(status, Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== "status")));
      res.end(all.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/remote.git`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("over HTTP it authenticates git with the token as Basic auth, as the workflow did, and never puts the token on a command line", async () => {
  const w = world();
  const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  // Every git the signer runs, with its arguments, logged.
  fs.writeFileSync(path.join(w.fake, "bin", "git"), `#!/usr/bin/env bash\necho "git $*" >> "$FAKE/calls"\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const server = await gitServer(path.dirname(w.remote), "synthetic-installation-token");
  try {
    w.writeConfig({ repository: { name: "fixture", url: server.url, branch: "main" } });
    const before = w.main();
    w.propose();
    const ran = await w.signAsync();
    assert.equal(ran.outcome?.result, "published", ran.stderr);
    assert.equal(git(w.remote, ["rev-parse", "main^"]), before, "fetched and pushed through the server");
    assert.ok(server.seen.length > 0 && server.seen.every((auth) => /^basic /i.test(auth)), "every request carried Basic auth");
    const calls = fs.readFileSync(path.join(w.fake, "calls"), "utf8");
    assert.match(calls, /^git .*push/m);
    assert.doesNotMatch(calls, /synthetic-installation-token|eC1hY2Nlc3MtdG9rZW46|extraheader/i, "no token, header or its base64 in any argv");
  } finally {
    await server.close();
  }
});

test("stopped mid-push by its watchdog's TERM, it revokes its token, switches itself off, and main doesn't move", async () => {
  const w = world();
  const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  // A push that stalls, as a hung transport would.
  fs.writeFileSync(path.join(w.fake, "bin", "git"), `#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = push ] && exec sleep 120; done\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const before = w.main();
  w.propose();
  const started = Date.now();
  // What boot.sh does: TERM to the signer's whole process group at the deadline.
  const ran = await new Promise<{ status: number | null }>((resolve) => {
    const child = spawn("bash", [SCRIPT, path.join(w.dir, "signer.json")], { env: { PATH: `${path.join(w.fake, "bin")}:${process.env.PATH}`, HOME: w.dir, LANG: "C", FAKE: w.fake }, detached: true });
    const timer = setTimeout(() => process.kill(-child.pid!, "SIGTERM"), 4_000);
    child.on("close", (status) => (clearTimeout(timer), resolve({ status })));
  });
  assert.ok(Date.now() - started < 30_000, "it ended soon after TERM");
  assert.notEqual(ran.status, 0);
  assert.ok(fs.existsSync(path.join(w.fake, "revoked")), "the installation token was revoked");
  assert.equal(fs.readFileSync(path.join(w.fake, "groups"), "utf8"), "signer-group 0\n");
  assert.equal(w.main(), before);
});

test("a provider move waits for every listed machine's report of a commit with the providers verifier; nothing else waits on them", () => {
  const providers = (codex: string) => ({ top: { providers: { "@openai/codex": codex } } });
  /** A world whose main pins Codex at 0.50.0, past the commit that stands for the verifier change. */
  const lane = () => {
    const w = world();
    w.landPin(pin(OLD, w.oldRelease, providers("0.50.0")));
    return w;
  };
  // Every machine at or after the verifier change: published.
  const ready = lane();
  ready.machineReport("t3b-host", ready.reportOf("t3b-host", ready.main()));
  ready.propose({ pinText: pin(OLD, ready.oldRelease, providers("0.51.0")) });
  const published = ready.sign();
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.outcome?.result, "published");

  const held: [string, (w: ReturnType<typeof lane>) => void, RegExp][] = [
    ["a machine that hasn't reported", (w) => w.machineReport("t3b-host", null), /held: the provider CLIs move, and t3b-host hasn't reported the commit it runs/],
    ["a report that isn't JSON", (w) => w.machineReport("desktop", "not json"), /held: the provider CLIs move, and desktop's report can't be read/],
    ["two reports in one", (w) => w.machineReport("desktop", `${w.reportOf("desktop", w.first)}\n${w.reportOf("desktop", w.first)}`), /desktop's report can't be read/],
    ["a report naming another machine", (w) => w.machineReport("desktop", w.reportOf("t3b-host", w.first)), /desktop's report can't be read/],
    ["a report with another field", (w) => w.machineReport("desktop", JSON.stringify({ ...JSON.parse(w.reportOf("desktop", w.first)), extra: 1 })), /desktop's report can't be read/],
    ["a short commit", (w) => w.machineReport("desktop", w.reportOf("desktop", w.first.slice(0, 12))), /desktop's report can't be read/],
    ["a commit that isn't on main", (w) => w.machineReport("desktop", w.reportOf("desktop", "b".repeat(40))), new RegExp(`held: desktop reports ${"b".repeat(40)}, which isn't on main`)],
    ["a machine older than the verifier change", (w) => {
      // The verifier change is main's tip now; the desktop still runs the first commit.
      w.writeConfig({ machines: { ...w.config.machines!, providersSince: w.main() } });
      w.machineReport("t3b-host", w.reportOf("t3b-host", w.main()));
    }, /held: desktop runs [0-9a-f]{40}, from before the verifiers understood providers/],
    ["a configuration with no machines", (w) => w.writeConfig({ machines: undefined }), /held: the provider CLIs move, and this signer's configuration names no prefix/],
    ...["", "not-a-date", "2026-02-30T00:00:00Z", "2026-11-12T00:00:00+01:00", "2026-11-12 00:00:00Z", "2026-11-12T24:00:00Z"].map((at): [string, (w: ReturnType<typeof lane>) => void, RegExp] => [
      `a report dated ${JSON.stringify(at)}`,
      (w) => w.machineReport("desktop", JSON.stringify({ ...JSON.parse(w.reportOf("desktop", w.first)), at })),
      /held: the provider CLIs move, and desktop's report can't be read/,
    ]),
    ["an empty machine list", (w) => w.writeConfig({ machines: { ...w.config.machines!, names: [] } }), /lists no machines/],
  ];
  for (const [name, arrange, reason] of held) {
    const w = lane();
    arrange(w);
    const before = w.main();
    w.propose({ pinText: pin(OLD, w.oldRelease, providers("0.51.0")) });
    const ran = w.sign();
    assert.equal(ran.status, 1, `${name}: ${ran.stderr}`);
    assert.equal(ran.outcome?.result, "refused", name);
    assert.match(ran.outcome?.reason ?? "", reason, name);
    assert.equal(w.main(), before, `${name}: main didn't move`);
    assert.equal(ran.groups, "signer-group 0\n");
    // A channel move beside the provider move waits too: it's one commit that moves the providers.
    const both = lane();
    arrange(both);
    both.propose({ pinText: pin(NEW, both.newRelease, providers("0.51.0")) });
    assert.match(both.sign().outcome?.reason ?? "", reason, `${name}, beside a channel move`);
  }

  // A commit that doesn't move the providers never waits, whatever the reports say: with providers pinned and
  // unchanged, and with none pinned.
  for (const pinned of [true, false]) {
    const w = pinned ? lane() : world();
    w.machineReport("desktop", null);
    w.machineReport("t3b-host", "not json");
    w.writeConfig({ machines: undefined });
    w.propose({ pinText: pin(NEW, w.newRelease, pinned ? providers("0.50.0") : {}) });
    const ran = w.sign();
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.outcome?.result, "published", `a channel-only move${pinned ? " beside unchanged providers" : ""}`);
  }
});

test("a machine's report is read up to a small bound: an oversized one holds that provider move alone, and is never read in full", () => {
  const w = world();
  w.landPin(pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
  // A valid report padded with whitespace past a mebibyte.
  w.machineReport("desktop", `${w.reportOf("desktop", w.first)}${" ".repeat(1_048_576)}`);
  w.propose({ pinText: pin(OLD, w.oldRelease, { top: { providers: { "@openai/codex": "0.51.0" } } }) });
  const held = w.sign();
  assert.equal(held.status, 1, held.stderr);
  assert.match(held.outcome?.reason ?? "", /held: the provider CLIs move, and desktop's report is larger than 4096 bytes/);
  const reads = fs.readFileSync(path.join(w.fake, "reads"), "utf8").trim().split("\n").map((line) => line.split(" "));
  assert.ok(reads.length > 0 && reads.every(([, bytes]) => Number(bytes) <= 4097), `no read past the bound: ${JSON.stringify(reads)}`);
  // The next proposal, a channel move alone, publishes. (Outcomes are named by the second they're written, so the
  // held one is cleared first: `outcome` is the last one by name.)
  fs.rmSync(path.join(w.fake, "bucket", "signer", "outcomes"), { recursive: true, force: true });
  w.propose({ pinText: pin(NEW, w.newRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }) });
  const next = w.sign();
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.outcome?.result, "published");
  // A report at the bound, whitespace and all, is read and passes.
  const fits = world();
  fits.landPin(pin(OLD, fits.oldRelease, { top: { providers: { "@openai/codex": "0.50.0" } } }));
  const text = fits.reportOf("desktop", fits.first);
  fits.machineReport("desktop", text + " ".repeat(4096 - text.length));
  fits.propose({ pinText: pin(OLD, fits.oldRelease, { top: { providers: { "@openai/codex": "0.51.0" } } }) });
  assert.equal(fits.sign().outcome?.result, "published");
});

test("a sign the time limit kills fails as timed out, never as a refusal with no outcome", () => {
  const w = world();
  w.propose();
  // The fake AWS CLI stalls on the publish switch's parameter just past the harness's 60-second limit (sign.sh's TERM
  // trap waits for the stalled call, so a longer stall only makes this test slower).
  assert.throws(() => w.sign({ FAKE_STALL: "/ci/signer/publish" }), /sign\.sh timed out after 60 s and was killed, so it wrote no outcome/);
});
