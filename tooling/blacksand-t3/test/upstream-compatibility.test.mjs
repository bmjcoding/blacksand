// Reviewed upstream excerpts run through the production rules, with no network or app runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

import { makeRules } from "../lib/rules.mjs";
import { applyRules } from "../lib/strip-engine.mjs";
import { featureIndex } from "../lib/features.mjs";

const { fixtures } = JSON.parse(fs.readFileSync(new URL("./fixtures/upstream-compatibility.json", import.meta.url), "utf8"));
const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/blacksand/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));

function apply(id, source) {
  const rule = byId.get(id);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-compatibility-"));
  const log = console.log;
  try {
    const file = path.join(root, rule.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    console.log = () => {};
    const failures = applyRules(root, [rule]);
    return { failures, out: fs.readFileSync(file, "utf8") };
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
function applies(id, source) {
  const result = apply(id, source);
  assert.deepEqual(result.failures.map((failure) => failure.message), []);
  return result.out;
}
const drifts = (id, source) => assert.equal(apply(id, source).failures.length, 1, `${id} must stop`);

// A tiny effect interpreter for the injected control flow. Its services are fakes;
// it cannot load upstream packages, run a CLI, bind a port or reach the network.
const effect = (run) => ({
  run,
  pipe(...ops) { return ops.reduce((value, op) => op(value), this); },
  *[Symbol.iterator]() { return yield this; },
});
function run(generator) {
  let step = generator.next();
  while (!step.done) {
    try { step = generator.next(step.value.run()); }
    catch (error) { step = generator.throw(error); }
  }
  return step.value;
}
const Effect = {
  succeed: (value) => effect(() => value),
  fail: (error) => effect(() => { throw error; }),
  gen: (fn) => effect(() => run(fn())),
  orDie: (value) => value,
  catchTags: (handlers) => (value) => effect(() => {
    try { return value.run(); }
    catch (error) { if (handlers[error._tag]) return handlers[error._tag](error).run(); throw error; }
  }),
  mapError: (map) => (value) => effect(() => {
    try { return value.run(); } catch (error) { throw map(error); }
  }),
};

for (const [version, fixture] of Object.entries(fixtures)) {
  test(`${version}: analytics is a no-op and its exact layer stays strict`, () => {
    const id = "server/analytics-noop-layer";
    const out = applies(id, fixture.analytics);
    const sentinel = {};
    const service = vm.runInNewContext(stripTypeScriptTypes(`[${out}][0]`), {
      Effect: { void: sentinel, succeed: (value) => ({ succeeded: value }) },
      Layer: { provideMerge: (value) => value, succeed: (_, value) => value },
      AnalyticsService: { AnalyticsService: { of: (value) => value } },
    });
    assert.deepEqual(service.record(), { succeeded: false }, "nothing queued");
    assert.equal(service.recordOwners(), sentinel);
    assert.equal(service.flush, sentinel);
    assert.doesNotMatch(out, /AnalyticsService\.layer|ManagedPolicy\.layer/);
    drifts(id, fixture.analytics + fixture.analytics);
    drifts(id, fixture.analytics.replace("AnalyticsService.layer", "AnalyticsService.newLayer"));
  });

  test(`${version}: disabled cloud parks activation before acquiring any cloud service`, () => {
    const id = "server/cloud-reconcile-off";
    const out = applies(id, fixture.cloud);
    let parked = 0;
    const guard = out.slice(out.indexOf("        if (!hasCloudPublicConfig)"), out.indexOf("        const cloudLink ="));
    const task = vm.runInNewContext(`Effect.gen(function* () { ${guard} throw Error("cloud guard fell through"); })`, {
      hasCloudPublicConfig: false, cloudLinkParked: {}, Effect,
      Deferred: { succeed: () => effect(() => { parked++; }) },
      Layer: { effectDiscard: (value) => value },
      CloudLink: { get CloudLink() { throw Error("cloud service acquired"); } },
    });
    task.run();
    assert.equal(parked, 1);
    assert.equal(out.split("yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);").length - 1, 2);
    drifts(id, fixture.cloud.replaceAll("cloudLinkParked", "renamedParked"));
    drifts(id, fixture.cloud + "yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);\n");
    drifts(id, fixture.cloud + fixture.cloud);
    drifts(id, fixture.cloud.replace("ManagedLimits.allowsConnect", "ManagedLimits.newAllowsConnect"));
  });

  test(`${version}: packaged update UI uses Blacksand while retaining managed off and development guards`, () => {
    const id = "desktop/updater-enabled";
    const out = applies(id, fixture.desktop);
    const reason = vm.runInNewContext(`${stripTypeScriptTypes(out)}\ngetAutoUpdateDisabledReason`);
    const args = { policy: { mode: "default", message: null }, isDevelopment: false, isPackaged: true, platform: "darwin", isDebPackage: false, disabledByEnv: false, hasUpdateFeedConfig: false };
    assert.equal(reason(args), null, "Blacksand needs no stock feed");
    assert.match(reason({ ...args, isDevelopment: true }), /no update feed/);
    assert.match(reason({ ...args, isPackaged: false, hasUpdateFeedConfig: true }), /packaged production/);
    assert.equal(reason({ ...args, policy: { mode: "off", message: "Managed off" } }), "Managed off");
    assert.match(reason({ ...args, policy: { mode: "off", message: null } }), /turned off/);
    drifts(id, fixture.desktop.replace('    return args.policy.message ?? "Updates are turned off on this machine.";\n', '    return args.policy.message ?? "Updates are off.";\n'));
    drifts(id, fixture.desktop + fixture.desktop);
    drifts(id, fixture.desktop.replace("!args.hasUpdateFeedConfig", "!args.feedConfigured"));
  });
}

test("core privacy and execution-barrier rules stay strict", () => {
  for (const id of ["server/analytics-noop-layer", "server/cloud-reconcile-off", "desktop/updater-enabled", "server/no-tailscale-serve-config"]) {
    assert.equal(featureIndex(rules).get(id), undefined, `${id} stays strict`);
  }
});
