// node --test test/: the welcome screen and Settings → About no longer claim
// T3 Code (blacksand) collects usage data (rules web/privacy-text-*, feature privacy-text).
// The fixtures are upstream's text as the pin ships it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { featureByName, featureIndex } from "../lib/features.mjs";
import { makeRules } from "../lib/rules.mjs";
import { applyRules } from "../lib/strip-engine.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const ids = ["web/privacy-text-link", "web/privacy-text-welcome-page", "web/privacy-text-about"];
const PAGE = "apps/web/src/components/onboarding/WelcomePage.tsx";
/** `text` split where brand/name would rewrite it. */
const brand = (text) => text.split(rules.find((rule) => rule.id === "brand/name").find);

const UPSTREAM = {
  "apps/web/src/legalLinks.ts": 'export const PRIVACY_POLICY_URL = "https://t3.codes/privacy-policy";\n',
  "apps/web/src/components/onboarding/WelcomePage.tsx": `import { PRIVACY_POLICY_URL } from "../../legalLinks";
function TelemetryNotice({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const messages = useMessages();
  const telemetryOff = managedTelemetryOffMessage(useManagedPolicy(environmentId), messages);
  return (
    <p className="mt-auto pt-12 text-2xs leading-relaxed text-muted-foreground/70">
      {telemetryOff === undefined ? (
        <T>
          T3 Code collects pseudonymous product usage data to improve the app. To opt out, see the{" "}
          <a
            className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
            href={PRIVACY_POLICY_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            privacy policy
          </a>
          .
        </T>
      ) : (
        <>
          {telemetryOff}{" "}
          <T>
            See the{" "}
            <a
              className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              privacy policy
            </a>
            .
          </T>
        </>
      )}
    </p>
  );
}
`,
  "apps/web/src/components/settings/SettingsPanels.tsx": `import { PRIVACY_POLICY_URL } from "../../legalLinks";
      <SettingsSection id="legal" title={gt("Legal")}>
        <SettingsRow
          {...setting("privacy-policy")}
          description={
            telemetryOff === undefined
              ? gt(
                  "How we handle your data, including the pseudonymous product usage data T3 Code collects.",
                )
              : gt("How we handle your data. {telemetryOff}", { telemetryOff })
          }
          control={
            <Button
              render={<a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" />}
              size="sm"
              variant="outline"
            >
              <T>View policy</T>
            </Button>
          }
        />
`,
};

function tree(files = UPSTREAM) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-privacy-"));
  // The rest of what web/privacy-text-none-left scans.
  for (const dir of ["apps/desktop/src", "apps/server/src", "packages/shared/src"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

function applied() {
  const root = tree();
  const failures = applyRules(root, rules.filter((rule) => ids.includes(rule.id)));
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  return { failures, read };
}

test("the privacy sentences say T3 Code (blacksand) collects no usage data, and the links open Blacksand's privacy notes", () => {
  const { failures, read } = applied();
  assert.deepEqual(failures, []);
  const all = Object.keys(UPSTREAM).map(read).join("\n");
  assert.doesNotMatch(all, /pseudonymous|anonymous usage data/);
  assert.doesNotMatch(all, /t3\.codes/);
  assert.doesNotMatch(all, /privacy policy|View policy/);
  // brand/name keeps "T3 Code (blacksand)" and rewrites any other "T3 Code": none is left to turn into a false sentence.
  assert.doesNotMatch(all, /T3 Code(?! \(blacksand\))/, "nothing left for brand/name to turn into a false sentence");
  assert.equal(brand(all).length, 1, "brand/name leaves the privacy sentences as they are");
  assert.match(read("apps/web/src/legalLinks.ts"), /"https:\/\/github\.com\/bmjcoding\/blacksand\/blob\/main\/tooling\/blacksand-t3\/docs\/security\/privacy\.md"/);
  assert.match(read(PAGE), /T3 Code \(blacksand\) collects no usage data: this build of the app has its analytics and telemetry\n {6}removed\. \{telemetryOff\} /, "the managed policy's message stays");
  assert.match(read(PAGE), /href=\{PRIVACY_POLICY_URL\}[\s\S]*Blacksand privacy notes\n {6}<\/a>/, "the import stays used");
  assert.match(read("apps/web/src/components/settings/SettingsPanels.tsx"), /description=\{`T3 Code \(blacksand\) collects no usage data\./);
  assert.match(read("apps/web/src/components/settings/SettingsPanels.tsx"), /\$\{telemetryOff === undefined \? "" : ` \$\{telemetryOff\}`\}/, "the managed policy's message stays");
  assert.match(read("apps/web/src/components/settings/SettingsPanels.tsx"), /Read more\n/);
});

test("the privacy rules run before brand/name and form one feature: a reword upstream skips it instead of holding an update", () => {
  const order = rules.map((rule) => rule.id);
  for (const id of ids) assert.ok(order.indexOf(id) !== -1 && order.indexOf(id) < order.indexOf("brand/name"), id);
  const index = featureIndex(rules);
  for (const id of ids) assert.equal(index.get(id), "privacy-text");
  assert.ok(featureByName("privacy-text").label);
  // A reword drifts the feature, not the build.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-privacy-drift-"));
  fs.mkdirSync(path.dirname(path.join(root, PAGE)), { recursive: true });
  fs.writeFileSync(path.join(root, PAGE), "T3 Code collects usage data differently now.\n");
  assert.equal(applyRules(root, rules.filter((rule) => rule.id === "web/privacy-text-welcome-page")).length, 1);
});

test("a missing welcome page is drift, and any claim left drops the feature", () => {
  const byId = (id) => rules.find((rule) => rule.id === id);
  const [page, guard] = ["web/privacy-text-welcome-page", "web/privacy-text-none-left"].map(byId);
  const without = Object.fromEntries(Object.entries(UPSTREAM).filter(([name]) => name !== PAGE));
  assert.equal(applyRules(tree(without), [page]).length, 1);
  // A claim no rule rewrote (here, with none of them run) fails the guard, which is in the feature.
  assert.equal(featureIndex(rules).get(guard.id), "privacy-text");
  const left = applyRules(tree(), [guard]);
  assert.ok(left.length === 1 && /WelcomePage\.tsx:9 \(usage data claim\)/.test(left[0].message), left[0]?.message);
  // 0.1.14's wording, "pseudonymous product usage data", is a claim too.
  for (const text of [
    "T3 Code collects pseudonymous product usage data to improve the app.",
    'gt("How we handle your data, including the pseudonymous product usage data T3 Code collects.")',
  ]) {
    const later = applyRules(tree({ [PAGE]: `${text}\n` }), [guard]);
    assert.ok(later.length === 1 && /\(usage data claim\)/.test(later[0].message), text);
  }
});

test("a T3 privacy-policy link written out anywhere but the constant web/privacy-text-link rewrites drops the feature, not the build", () => {
  const privacy = rules.filter((rule) => ids.includes(rule.id) || rule.id === "web/privacy-text-none-left");
  const moved = "apps/web/src/components/onboarding/PrivacyNote.tsx";
  const root = tree({ ...UPSTREAM, [moved]: '<a href="https://t3.codes/privacy-policy">privacy policy</a>\n' });
  const failures = applyRules(root, privacy);
  assert.deepEqual(failures.map((failure) => failure.id), ["web/privacy-text-none-left"]);
  assert.match(failures[0].message, /PrivacyNote\.tsx:1 \(T3 privacy policy link\)/);
  // Optional: the build reports privacy-text as left out and goes on without it.
  assert.equal(featureIndex(rules).get("web/privacy-text-none-left"), "privacy-text");
});
