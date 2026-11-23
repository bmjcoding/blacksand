// node --test test/*.test.mjs: nothing in a build sends people to stock T3 (npx t3, t3.codes
// downloads, upstream's release pages): stock T3 would run outside blacksand-t3's privacy build.
// Each stock replacement is strict, and a final assertion fails the build on any match left.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { featureIndex } from "../lib/features.mjs";
import { STOCK_GUIDANCE, makeRules } from "../lib/rules.mjs";
import { applyRules, findAbsentViolations } from "../lib/strip-engine.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const index = featureIndex(rules);
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const assertion = byId.get("stock/no-stock-guidance");
const stockIds = rules.map((rule) => rule.id).filter((id) => /\/no-stock-|\/no-update-manually-/.test(id) && !id.startsWith("stock/"));
const matchesStock = (text) => STOCK_GUIDANCE.some(({ pattern }) => pattern.test(text));

test("the stock-guidance patterns catch upstream's ways to stock T3, not its version labels", () => {
  for (const stock of [
    'const FALLBACK_TRIAGE_COMMAND = "npx t3 triage";',
    "<CommandBlock command=\"npx t3 connect\" />",
    "Pair with the matching CLI instead: \\`npx t3@${this.serverVersion} pair\\`.",
    "Use `npx t3@latest` if `t3` is missing",
    "return `npm install --global --prefix ${prefix} t3@${targetVersion}`;",
    "pnpm dlx t3 serve",
    "bunx t3",
    'const DOWNLOAD_URL = "https://t3.codes/download";',
    "curl -fsSL https://t3.codes/install.sh | sh",
    'const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";',
    "or, update manually using",
  ]) {
    assert.ok(matchesStock(stock), stock);
  }
  for (const label of [
    "`Reconnected on t3@${result.value.targetVersion}.`",
    "`t3@${targetVersion} is not on npm yet`",
    "Remove it the same way (`npm uninstall -g t3`, or delete the checkout).",
    "needs a manual update",
    "npx t3code-extras",
    "~/.blacksand/t3/bin/t3 update",
    "`t3 pair`",
  ]) {
    assert.ok(!matchesStock(label), label);
  }
});

test("every stock replacement is strict, runs before the brand rule, and leaves no stock text", () => {
  const order = rules.map((rule) => rule.id);
  assert.ok(stockIds.length >= 14, stockIds.join(", "));
  for (const id of stockIds) {
    assert.equal(index.get(id), undefined, `${id} must be strict`);
    assert.ok(order.indexOf(id) < order.indexOf("brand/name"), `${id} anchors on upstream's "T3 Code"`);
    for (const edit of byId.get(id).edits) {
      if (typeof edit.replace === "string") assert.ok(!matchesStock(edit.replace), `${id} writes stock text: ${edit.replace}`);
    }
  }
  assert.equal(order.at(-1), "stock/no-stock-guidance", "the assertion runs after every rule, the brand rule included");
  assert.equal(index.get("stock/no-stock-guidance"), undefined, "a match stops the update");
});

const tree = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-stock-guidance-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
};

test("the assertion fails the build on shipped source, and skips tests, fixtures and comments", () => {
  const root = tree({
    "apps/web/src/lib/bootError.ts": 'const A = "npx t3 triage";\n// npx t3 users see onboarding\n',
    "apps/web/src/lib/bootError.test.ts": 'const A = "npx t3 triage";\n',
    "apps/web/src/testing/fake.ts": 'const A = "npx t3 serve";\n',
    "apps/web/index.html": '<a href="https://t3.codes/download">get</a>\n',
    "apps/desktop/src/app/x.ts": "/**\n * see https://github.com/pingdotgg/t3code/releases\n */\nconst ok = 1;\n",
    "apps/server/src/x.ts": "const label = `t3@${version}`;\n",
    "packages/shared/src/release.ts": 'export const URL = "https://github.com/pingdotgg/t3code/releases";\n',
    "packages/shared/scripts/gen.ts": 'const A = "npx t3";\n',
    "packages/provider-testing/src/x.ts": 'const A = "npx t3";\n',
    "packages/shared/src/node_modules/x/index.js": 'const A = "npx t3";\n',
  });
  const hits = findAbsentViolations(root, assertion);
  assert.deepEqual(hits.sort(), [
    "apps/web/index.html:1 (t3.codes download)",
    "apps/web/src/lib/bootError.ts:1 (npx t3)",
    "packages/shared/src/release.ts:1 (stock releases)",
  ]);
  const failures = applyRules(root, [assertion]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].id, "stock/no-stock-guidance");
  assert.match(failures[0].message, /3 line\(s\) still match: .*bootError\.ts:1 \(npx t3\)/);
  fs.rmSync(root, { recursive: true });
});

test("the assertion passes a clean tree and never follows a symlink out", () => {
  const outside = tree({ "leak.ts": 'const A = "npx t3";\n' });
  const root = tree({
    "apps/web/src/a.ts": "export const ok = 1;\n",
    "apps/web/index.html": "<title>x</title>\n",
    "apps/desktop/src/a.ts": "export const ok = 1;\n",
    "apps/server/src/a.ts": "export const ok = 1;\n",
    "packages/contracts/src/a.ts": "export const ok = 1;\n",
  });
  fs.mkdirSync(path.join(root, "packages", "shared"), { recursive: true });
  fs.symlinkSync(path.join(outside, "leak.ts"), path.join(root, "apps/web/src/leak.ts"));
  fs.symlinkSync(outside, path.join(root, "packages", "shared", "src"));
  fs.symlinkSync(outside, path.join(root, "packages", "linked"));
  assert.deepEqual(findAbsentViolations(root, assertion), []);
  assert.deepEqual(applyRules(root, [assertion]), []);
  fs.rmSync(root, { recursive: true });
  fs.rmSync(outside, { recursive: true });
});

const rewrite = byId.get("stock/own-t3");
const SCANNED = {
  "apps/web/src/a.ts": "export const ok = 1;\n",
  "apps/web/index.html": "<title>x</title>\n",
  "apps/desktop/src/a.ts": "export const ok = 1;\n",
  "apps/server/src/a.ts": "export const ok = 1;\n",
  "packages/contracts/src/a.ts": "export const ok = 1;\n",
};

test("stock/own-t3 rewrites plain stock commands in shipped guidance prose, before the assertion", () => {
  const forms = [
    ["- How is T3 Code running on this machine: \\`npx t3 serve\\` in a terminal, the", "- How is T3 Code running on this machine: \\`t3 serve\\` in a terminal, the"],
    ['or run <code className="font-mono">npx t3 serve</code>.', 'or run <code className="font-mono">t3 serve</code>.'],
    ["run `npx -y t3@latest serve` or `pnpm dlx t3 serve`, then `bunx t3@1.2.3 pair`.", "run `t3 serve` or `t3 serve`, then `t3 pair`."],
    ['"Run sudo npx t3 browser setup, then try again."', '"Run sudo t3 browser setup, then try again."'],
    // A simple property-access version: the matching CLI's, which this build's t3 is.
    ["  hint: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`,", "  hint: `t3 pair${baseDirArgs}`,"],
    ["Keep using npx t3.`,", "Keep using t3.`,"],
  ];
  const root = tree({
    ...SCANNED,
    ...Object.fromEntries(forms.map(([text], i) => [`apps/web/src/form${i}.tsx`, `${text}\n`])),
    // Upstream's tests and comments stay as upstream wrote them: they're not shipped guidance.
    "apps/web/src/form.test.ts": 'expect(command).toBe("npx t3 triage");\n',
    "apps/web/src/comment.ts": "// npx t3 users see onboarding\nexport const ok = 1;\n",
  });
  assert.deepEqual(applyRules(root, [rewrite, assertion]), []);
  forms.forEach(([, want], i) => assert.equal(fs.readFileSync(path.join(root, `apps/web/src/form${i}.tsx`), "utf8"), `${want}\n`));
  assert.equal(fs.readFileSync(path.join(root, "apps/web/src/form.test.ts"), "utf8"), 'expect(command).toBe("npx t3 triage");\n');
  assert.equal(fs.readFileSync(path.join(root, "apps/web/src/comment.ts"), "utf8"), "// npx t3 users see onboarding\nexport const ok = 1;\n");
  fs.rmSync(root, { recursive: true });
  const order = rules.map((rule) => rule.id);
  for (const id of stockIds) assert.ok(order.indexOf(id) < order.indexOf(rewrite.id), `${id} anchors on upstream's own wording`);
  assert.ok(order.indexOf(rewrite.id) < order.indexOf(assertion.id));
  assert.equal(index.get(rewrite.id), undefined, "strict");
});

test("stock/own-t3 leaves anything but a whole, plain command as it is, and the assertion refuses it", () => {
  const kept = [
    "`Reconnected on t3@${result.value.targetVersion}.`",
    "npx t3code-extras",
    "~/.blacksand/t3/bin/t3 update",
    "${RELEASES_URL}/tag/v${current.version}",
  ];
  const left = [
    // Versions that aren't a static tag or a simple property access: never half-rewritten.
    "`npx t3@${String({ version: target.descriptor.serverVersion }.version)} pair`",
    "`npx t3@${versionOf(channel)} serve`",
    '`npx t3@${nightly ? "nightly" : version} serve`',
    "`npx t3@${`${major}.${minor}`} serve`",
    // Another package, or a prefixed or pathed runner.
    '"npx t3.tools serve"',
    '"custom-npx t3 serve"',
    '"/usr/local/bin/npx t3 serve"',
    // Links: never rewritten, a link in another link included.
    '"https://t3.codes/download"',
    '"https://example.com/redirect?url=https://t3.codes/download"',
    '"https://github.com/pingdotgg/t3code/releases"',
    "npm install -g t3@latest",
    "curl -fsSL https://t3.codes/install.sh | sh",
    "Run `t3 service install` to repair it.",
  ];
  const root = tree({ ...SCANNED, "apps/web/src/kept.ts": kept.join("\n") + "\n", "apps/server/src/planted.ts": left.join("\n") + "\n" });
  const failures = applyRules(root, [rewrite, assertion]);
  assert.equal(fs.readFileSync(path.join(root, "apps/web/src/kept.ts"), "utf8"), kept.join("\n") + "\n");
  assert.equal(fs.readFileSync(path.join(root, "apps/server/src/planted.ts"), "utf8"), left.join("\n") + "\n", "nothing partly rewritten");
  assert.deepEqual(failures.map((failure) => failure.id), ["stock/no-stock-guidance"]);
  for (let line = 1; line <= left.length; line++) assert.match(failures[0].message, new RegExp(`planted\\.ts:${line} `), left[line - 1]);
  fs.rmSync(root, { recursive: true });
  // A stock form in a new file the rewrite didn't reach still stops the build: the assertion alone.
  const planted = tree({ ...SCANNED, "apps/desktop/src/new.ts": 'export const HINT = "npx t3 serve";\n' });
  assert.match(applyRules(planted, [assertion])[0].message, /apps\/desktop\/src\/new\.ts:1 \(npx t3\)/);
  fs.rmSync(planted, { recursive: true });
});

test("the triage playbook's install question can't keep `npx t3 serve` by moving where the rewrite doesn't read", () => {
  // Every rule that touches the playbook, then the rewrite and the assertion, as the build runs them.
  const triage = byId.get("server/no-stock-commands-triage-prompt");
  const chain = [triage, rewrite, assertion];
  const file = triage.file;
  // The playbook as the pin ships it: the rule's own anchors (the 4838 apply checks them).
  const playbook = triage.edits.map((edit) => edit.find).join("");
  const question = "- How is T3 Code running on this machine: \\`npx t3 serve\\` in a terminal, the\n";
  assert.ok(playbook.includes(question));
  const run = (files) => {
    const root = tree({ ...SCANNED, ...files });
    const failures = applyRules(root, chain).map((failure) => failure.id);
    const shipped = Object.keys(files).map((name) => fs.readFileSync(path.join(root, name), "utf8")).join("\n");
    fs.rmSync(root, { recursive: true });
    return { failures, shipped };
  };
  const clean = run({ [file]: playbook });
  assert.deepEqual(clean.failures, []);
  assert.match(clean.shipped, /- How is T3 Code running on this machine: \\`t3 serve\\` in a terminal, the\n/);
  for (const [name, files] of Object.entries({
    // A `*` bullet: a line the rewrite and the assertion read as a comment.
    "a * bullet": { [file]: playbook.replace(question, question.replace("- How", "* How")) },
    // A `/* … */` opening the line, inside the template.
    "a /* */ line": { [file]: playbook.replace(question, `/* Identify the installation */ ${question}`) },
    // The question moved to a production module under build/, a folder the rewrite and the assertion skip.
    "an extracted module": {
      [file]: 'import { INSTALL_QUESTION } from "./build/installQuestion.ts";\n' + playbook.replace(question, "${INSTALL_QUESTION}\n"),
      "apps/server/src/triage/build/installQuestion.ts": `export const INSTALL_QUESTION = ${JSON.stringify(question.trimEnd().replaceAll("\\`", "`"))};\n`,
    },
  })) {
    const { failures, shipped } = run(files);
    // A strict failure, or the question rewritten whole: no stock command left in what ships.
    const rewritten = failures.length === 0 && !/npx t3/.test(shipped) && /\\`t3 serve\\` in a terminal/.test(shipped);
    assert.ok(failures.includes(triage.id) || rewritten, `${name}: ${JSON.stringify(failures)}`);
    assert.equal(index.get(triage.id), undefined, "strict");
  }
});

test("every command or link the app runs, copies or opens has its own strict anchor: a refactor of it stops the update", () => {
  // [rule, upstream's line at the pin, the same thing built another way]
  const generators = [
    ["client/no-stock-commands-browser-setup", '  return { need: "sandbox", command: "sudo npx t3 browser setup" };\n', '  return { need: "sandbox", command: ["sudo", "npx", "t3", "browser", "setup"].join(" ") };\n'],
    ["web/no-stock-commands-triage", 'export const TRIAGE_CLI_COMMAND = "npx t3 triage";\n', 'export const TRIAGE_CLI_COMMAND = ["npx", "t3", "triage"].join(" ");\n'],
    ["web/no-stock-downloads-branding", 'export const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";\n', 'export const DESKTOP_DOWNLOAD_URL = new URL("/download", "https://t3.codes").href;\n'],
  ];
  for (const [id, line, refactored] of generators) {
    const rule = byId.get(id);
    assert.equal(index.get(id), undefined, `${id} is strict`);
    const at = (text) => {
      const root = tree({ [rule.file]: text });
      const failures = applyRules(root, [rule]);
      fs.rmSync(root, { recursive: true });
      return failures;
    };
    assert.deepEqual(at(line), [], id);
    assert.equal(at(refactored).length, 1, `${id}: a refactored command stops the update`);
  }
  // The rest are edits in rules that do more: the boot error's triage command and download link,
  // the startup recovery's releases link, and `t3 pair`'s matching-CLI command.
  for (const [id, find] of [
    ["web/no-stock-downloads-boot-error", 'const FALLBACK_TRIAGE_COMMAND = "npx t3 triage";\n'],
    ["web/no-stock-downloads-boot-error", 'const DOWNLOAD_URL = "https://t3.codes/download";\n'],
    ["desktop/no-stock-releases-startup-recovery", 'const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";\n'],
    ["server/no-stock-commands-pair", "          pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`,\n"],
  ]) {
    assert.ok(byId.get(id).edits.some((edit) => edit.find === find && !matchesStock(edit.replace)), `${id} anchors ${find}`);
  }
});

test("a root upstream moved stops the build instead of passing an empty check", () => {
  const root = tree({ "apps/web/src/a.ts": "export const ok = 1;\n", "apps/web/index.html": "<title>x</title>\n", "apps/server/src/a.ts": "\n" });
  fs.mkdirSync(path.join(root, "packages", "contracts"), { recursive: true });
  const failures = applyRules(root, [assertion]);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /apps\/desktop\/src no longer exists/);
  fs.mkdirSync(path.join(root, "apps", "desktop", "src"), { recursive: true });
  assert.match(applyRules(root, [assertion])[0].message, /packages\/\*\/src no longer exists/);
  fs.rmSync(root, { recursive: true });
});

// Upstream's InstallT3Commands.tsx as the pinned release ships it (0.1.12-nightly.20261122.5111), the
// file rule web/no-stock-commands-install-t3 rewrites; upstream added it in 0.1.8-nightly.20261109.4399.
const INSTALL_T3_COMMANDS = `import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install \`t3\`, then run \`command\`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command="curl -fsSL https://t3.codes/install.sh | sh" />
      <p className="text-xs text-muted-foreground">Windows (PowerShell)</p>
      <CommandBlock command="irm https://t3.codes/install.ps1 | iex" />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">t3</code>. If{" "}
          <code className="font-mono">t3</code> is not found after installing, add the folder the
          installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
`;

// Commits: the pinned release, which has no InstallT3Commands.tsx, and the one that added it.
const AT_4179 = "9e85538535c8553901351112ab02dd1dd62db5ee";
const AT_4399 = "357fb754fa9dae4111f0945fb8a13d30b012a62a";

// The engine's missingAt, on a real stock rule: as if the commit before the one that added its file were audited.
const auditedMissing = { ...byId.get("web/no-stock-commands-install-t3"), missingAt: [AT_4179] };

test("a stock rule may find its file missing only at an audited release without it, and holds every anchor once it's there", () => {
  const rule = auditedMissing;
  const file = path.join("apps/web/src/components/InstallT3Commands.tsx");
  assert.ok(rule.missingAt.includes(AT_4179));
  assert.ok(!rule.missingAt.includes(AT_4399));
  // Missing at the pinned release (0.1.8-nightly.20261104.4179), audited: nothing to rewrite, and nothing written.
  const empty = tree({ "apps/web/src/a.ts": "export const ok = 1;\n" });
  assert.deepEqual(applyRules(empty, [rule], { target: AT_4179 }), []);
  assert.equal(fs.existsSync(path.join(empty, file)), false);
  // Missing anywhere else (a release that has it, or a commit no one audited), or when the
  // build can't say which commit it is: upstream may have moved the text, so that's drift.
  for (const target of [AT_4399, "0".repeat(40), null, undefined, AT_4179.slice(0, 10)]) {
    const failures = applyRules(empty, [rule], { target });
    assert.equal(failures.length, 1, String(target));
    assert.match(failures[0].message, /InstallT3Commands\.tsx no longer exists/);
  }
  assert.equal(applyRules(empty, [rule]).length, 1, "no target given");
  fs.rmSync(empty, { recursive: true });

  for (const target of [AT_4179, AT_4399, null]) {
    const root = tree({ [file]: INSTALL_T3_COMMANDS });
    assert.deepEqual(applyRules(root, [rule], { target }), []);
    const out = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(!out.split("\n").some(matchesStock), out);
    assert.match(out, /Settings → About installs the\{" "\}\n {8}<code className="font-mono">t3<\/code> command\), run\n {6}<\/p>\n {6}<CommandBlock command=\{command\} \/>\n {4}<\/div>/);
    fs.rmSync(root, { recursive: true });
  }

  // Present but changed: drift, as for any rule, audited release or not.
  for (const target of [AT_4179, AT_4399]) {
    const moved = tree({ [file]: INSTALL_T3_COMMANDS.replace("macOS, Linux", "macOS and Linux") });
    const failures = applyRules(moved, [rule], { target });
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /expected 1 match\(es\)/);
    fs.rmSync(moved, { recursive: true });
  }
});

test("stock text moved out of an audited missing file isn't let through: the file's absence fails an unaudited commit", () => {
  // InstallT3Commands.tsx gone, its installer text moved into JSON the final assertion
  // doesn't read. Only an audited commit (which has no such text) may skip the file.
  const root = tree({
    "apps/web/src/moved.tsx": 'import commands from "./data/commands.json";\nexport const Install = () => <code>{commands.install}</code>;\n',
    "apps/web/src/data/commands.json": '{ "install": "curl -fsSL https://t3.codes/install.sh | sh" }\n',
    "apps/web/index.html": "<title>x</title>\n",
    "apps/desktop/src/a.ts": "export const ok = 1;\n",
    "apps/server/src/a.ts": "export const ok = 1;\n",
    "packages/contracts/src/a.ts": "export const ok = 1;\n",
  });
  const ids = (target) => applyRules(root, [auditedMissing, assertion], { target }).map((failure) => failure.id).sort();
  assert.deepEqual(ids(AT_4399), ["web/no-stock-commands-install-t3"]);
  assert.deepEqual(ids(null), ["web/no-stock-commands-install-t3"]);
  assert.deepEqual(ids(AT_4179), [], "an audited commit, which has no such text");
  fs.rmSync(root, { recursive: true });
});

test("`t3 install` names T3 Code (blacksand)'s own t3 command, not t3.codes' installers", () => {
  const rule = byId.get("server/no-stock-commands-install");
  const file = "apps/server/src/cli/install.ts";
  const root = tree({
    [file]:
      '  const windows = platform === "win32";\n  if (Option.isNone(runtime)) {\n    const script = windows\n' +
      '      ? "irm https://t3.codes/install.ps1 | iex"\n      : "curl -fsSL https://t3.codes/install.sh | sh";\n' +
      "    return yield* new CliInstallError({\n" +
      "      reason: `Only the standalone t3 can install itself. Use \\`${script}\\`, or Settings in the desktop app.`,\n" +
      "    });\n  }\n" +
      "      reason: `A t3.cmd cannot run ${executable}, because the path has % or non-ASCII characters. Keep using npx t3.`,\n",
  });
  assert.deepEqual(applyRules(root, [rule]), []);
  const out = fs.readFileSync(path.join(root, file), "utf8");
  assert.ok(!out.split("\n").some(matchesStock), out);
  assert.match(out, /reason: "T3 Code \(blacksand\) installs its t3 command from the desktop app: Settings → About\.",/);
  assert.match(out, /because the path has % or non-ASCII characters\.`,\n/);
  fs.rmSync(root, { recursive: true });
});

test("only rules that take something out may name releases a file is missing at, and the engine refuses any other", () => {
  // Every file the rules edit is there at the pin: no rule names releases it's missing at.
  // (During a port, files new in the release it moves to may be: test/strip-rules.test.mjs.)
  assert.deepEqual(rules.filter((rule) => "missingAt" in rule).map((rule) => rule.id), []);
  const root = tree({ "apps/web/src/a.ts": "a\n" });
  // The engine, not just this test: a rule that changes or adds something can't skip its file.
  for (const rule of [
    { id: "privacy/example", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "b" }] },
    { id: "speech/example", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "" }, { find: "c", replace: "d" }] },
    { id: "web/example-file", kind: "write", file: "apps/web/src/new.ts", content: "x\n" },
    { id: "privacy/example-transform", kind: "transform", file: "apps/web/src/a.ts", transform: (text) => text },
    { id: "web/no-stock-example", kind: "transform", file: "apps/web/src/a.ts", transform: (text) => text },
    { id: "web/privacy-text-example", kind: "transform", file: "apps/web/src/a.ts", transform: (text) => text },
    // A dictation stand-in swaps imports for the inert one, and nothing else.
    { id: "speech/web-no-dictation-x", file: "apps/web/src/gone.ts", edits: [{ find: ' from "~/speech/x";\n', replace: ' from "~/elsewhere";\n' }] },
    { id: "speech/web-no-dictation-x", file: "apps/web/src/gone.ts", edits: [{ find: "useSpeech();\n", replace: ' from "~/blacksandNoSpeech";\n' }] },
    { id: "speech/other-x", file: "apps/web/src/gone.ts", edits: [{ find: ' from "~/speech/x";\n', replace: ' from "~/blacksandNoSpeech";\n' }] },
  ]) {
    assert.throws(() => applyRules(root, [{ ...rule, missingAt: [AT_4179] }], { target: AT_4179 }), /may name releases a file is missing at/, rule.id);
  }
  // Even when its file is there, and even if the rule would never run first.
  assert.throws(() => applyRules(root, [assertion, { id: "privacy/example", file: "apps/web/src/a.ts", edits: [{ find: "a", replace: "b" }], missingAt: [AT_4179] }]), /may name releases/);
  assert.equal(fs.readFileSync(path.join(root, "apps/web/src/a.ts"), "utf8"), "a\n", "nothing applied");
  for (const missingAt of [[], ["9e855385"], "9e85538535c8553901351112ab02dd1dd62db5ee"]) {
    assert.throws(() => applyRules(root, [{ id: "web/no-stock-x", file: "apps/web/src/gone.ts", edits: [{ find: "npx t3", replace: "t3" }], missingAt }]), /40-character shas/);
  }
  // A privacy-text replacement may: it takes out upstream's usage-data claim (web/privacy-text-none-left catches any left).
  assert.deepEqual(applyRules(root, [{ id: "web/privacy-text-x", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "b" }], missingAt: [AT_4179] }], { target: AT_4179 }), []);
  // An offline replacement may, with its absent rule after it (here, nothing networked is left).
  const offline = { id: "source-control/offline-example", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "b" }], missingAt: [AT_4179] };
  const backstop = { id: "source-control/offline-example-none-left", kind: "absent", roots: ["apps/web/src"], include: /\.ts$/, patterns: [{ label: "call", pattern: /fetch\(/ }] };
  assert.deepEqual(applyRules(root, [offline, backstop], { target: AT_4179 }), []);
  // Not without its backstop, nor with it first, nor with a backstop that isn't an absent rule.
  for (const rules of [[offline], [backstop, offline], [offline, { ...backstop, kind: undefined, file: "apps/web/src/a.ts", edits: [] }]]) {
    assert.throws(() => applyRules(root, rules, { target: AT_4179 }), /needs its absent rule source-control\/offline-example-none-left after it/);
  }
  // A deletion may: every edit takes its anchor out.
  assert.deepEqual(applyRules(root, [{ id: "speech/example", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "" }], missingAt: [AT_4179] }], { target: AT_4179 }), []);
  // A dictation stand-in may: its imports become the inert ones.
  const standIn = { id: "speech/web-no-dictation-x", file: "apps/web/src/gone.ts", edits: [{ find: ' from "~/speech/x";\n', replace: ' from "~/blacksandNoSpeech";\n' }] };
  assert.deepEqual(applyRules(root, [{ ...standIn, missingAt: [AT_4179] }], { target: AT_4179 }), []);
  // Any other rule whose file is gone is drift.
  const failures = applyRules(root, [{ id: "other", file: "apps/web/src/gone.ts", edits: [{ find: "a", replace: "b" }] }], { target: AT_4179 });
  assert.match(failures[0].message, /other: apps\/web\/src\/gone\.ts no longer exists/);
  fs.rmSync(root, { recursive: true });
});

test("an upstream commit title naming a stock command, in the version card's changelog, isn't guidance; stock text elsewhere still fails", () => {
  const titles = ["docs: run npx t3 connect on a second machine", "fix: t3.codes/download link on the boot screen"];
  const build = {
    version: "0.0.0-test",
    sha: "0".repeat(40),
    changes: { upstream: { since: "v0", repo: "https://github.com/pingdotgg/t3code", items: titles.map((title, i) => ({ sha: String(i).repeat(40), title })) } },
  };
  const withChanges = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build });
  const write = withChanges.find((rule) => rule.id === "web/blacksand-build-info");
  const check = withChanges.find((rule) => rule.id === "stock/no-stock-guidance");
  const clean = {
    "apps/web/src/a.ts": "export const ok = 1;\n",
    "apps/web/index.html": "<title>x</title>\n",
    "apps/desktop/src/a.ts": "export const ok = 1;\n",
    "apps/server/src/a.ts": "export const ok = 1;\n",
    "packages/contracts/src/a.ts": "export const ok = 1;\n",
  };
  const root = tree(clean);
  assert.deepEqual(applyRules(root, [write, check]), []);
  assert.ok(fs.readFileSync(path.join(root, "apps/web/src/blacksandBuild.ts"), "utf8").includes("npx t3 connect"), "the title is in the changelog");
  fs.rmSync(root, { recursive: true });
  // The same text anywhere else is still caught, and so is a file only named like it elsewhere.
  const leaky = tree({ ...clean, "apps/web/src/changelog.ts": `export const T = ${JSON.stringify(titles[0])};\n`, "apps/server/src/blacksandBuild.ts": 'const A = "npx t3";\n' });
  assert.deepEqual(findAbsentViolations(leaky, check).sort(), ["apps/server/src/blacksandBuild.ts:1 (npx t3)", "apps/web/src/changelog.ts:1 (npx t3)"]);
  fs.rmSync(leaky, { recursive: true });
});

test("the assertion leaves out only files a strict blacksand rule writes whole, before it runs", () => {
  const order = rules.map((rule) => rule.id);
  for (const file of assertion.exclude ?? []) {
    const writer = rules.find((rule) => rule.kind === "write" && rule.file === file);
    assert.ok(writer, `${file} is written whole by a blacksand rule`);
    assert.equal(index.get(writer.id), undefined, `${writer.id} is strict: no feature can drop it`);
    assert.ok(order.indexOf(writer.id) < order.indexOf(assertion.id), `${writer.id} runs before the assertion`);
  }
  assert.deepEqual(assertion.exclude, ["apps/web/src/blacksandBuild.ts"]);
});

test("an upstream file at the changelog's path stops the build instead of going unscanned", () => {
  const write = byId.get("web/blacksand-build-info");
  const root = tree({
    "apps/web/src/blacksandBuild.ts": 'export const A = "npx t3";\n',
    "apps/web/index.html": "<title>x</title>\n",
    "apps/desktop/src/a.ts": "export const ok = 1;\n",
    "apps/server/src/a.ts": "export const ok = 1;\n",
    "packages/contracts/src/a.ts": "export const ok = 1;\n",
  });
  const failures = applyRules(root, [write, assertion]);
  assert.ok(failures.some((failure) => failure.id === "web/blacksand-build-info"), JSON.stringify(failures));
  assert.equal(index.get("web/blacksand-build-info"), undefined, "a strict failure holds the release; no feature retry drops the writer");
  fs.rmSync(root, { recursive: true });
});
