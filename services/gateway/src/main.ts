// The gateway as a service: `node src/main.ts [serve]`, plus the owner's offline tools. README.md beside this package lists every
// input. Nothing has a default: the environment names the policy and its digest, the state directory and the image identity.
//
//   node src/main.ts serve                      read the environment, verify everything, listen
//   node src/main.ts init                       offline: create a new state directory (refuses a non-empty one)
//   node src/main.ts archive SEQ DEST LINE_BYTES offline: move whole record segments up to SEQ to DEST
//   node src/main.ts migrate-kills LEGACY MAP   offline: import a legacy kills.jsonl under an owner-verified prefix→issuer map
//   node src/main.ts resolve-restore ISS SESSION offline: pair an unfinished session restore with what the journal now holds
//   node src/main.ts resolve-resume ISS         offline: pair an unfinished issuer resume with what the journal now holds
//
// `serve` reports on stdout with lifecycle.ts's stdio-v1 lines (`ready` once every bind is up and state is verified, `unavailable`
// on SIGTERM) and dies with one fixed code on stderr and exit 1: `invalid_config`, `pin_mismatch`, `state_unavailable` (a missing
// or damaged journal, records or volume, or an unfinished loosening) or `bind_unsafe`. Nothing partial is ever served.
import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config.ts";
import { Fatal, createLifecycle, fatalCode } from "./lifecycle.ts";
import { PolicyError, loadGatewayPolicy } from "./policy.ts";
import { resolveRestore, resolveResume } from "./runs.ts";
import { startGateway } from "./server.ts";
import { archiveRecords, initState, migrateLegacyKills, openState } from "./state.ts";

const die = (message: string): never => {
  process.stderr.write(`blacksand-gateway: ${message}\n`);
  process.exit(1);
};

/** The release manifest's `shutdown.timeoutMs` (addendum §6): SIGTERM closes within it or exits 1. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

const [command = "serve", ...args] = process.argv.slice(2);
try {
  if (command === "init") {
    // Offline init (addendum §6): its failures are the service codes on stderr, one line, exit 1 (A14).
    const life = createLifecycle({ role: "gateway", mode: "production" });
    const dir = process.env.BLACKSAND_STATE_DIR;
    if (!dir || !path.isAbsolute(dir)) life.fatal("invalid_config");
    let volumeId = "";
    try {
      ({ volumeId } = initState(dir!));
    } catch {
      // A non-empty or unusable directory: never initialized over, never overwritten.
      life.fatal("state_unavailable");
    }
    process.stdout.write(`${JSON.stringify({ event: "blacksand_gateway.initialized", volumeId })}\n`);
  } else if (command === "archive") {
    const dir = process.env.BLACKSAND_STATE_DIR ?? die("BLACKSAND_STATE_DIR is required");
    const [through, dest, lineBytes] = args;
    if (!through || !/^[1-9][0-9]*$/.test(through) || !dest || !lineBytes || !/^[1-9][0-9]*$/.test(lineBytes)) die("usage: archive THROUGH_SEQ DEST LINE_BYTES (the policy's records.lineBytes)");
    process.stdout.write(`${JSON.stringify(archiveRecords(dir, Number(through), dest!, { lineBytes: Number(lineBytes) }))}\n`);
  } else if (command === "migrate-kills") {
    const dir = process.env.BLACKSAND_STATE_DIR ?? die("BLACKSAND_STATE_DIR is required");
    const [legacy, map] = args;
    if (!legacy || !map) die("usage: migrate-kills LEGACY_KILLS_JSONL MAPPING_JSON");
    const mapping = JSON.parse(fs.readFileSync(map!, "utf8")) as { prefix: string; iss: string }[];
    process.stdout.write(`${JSON.stringify(migrateLegacyKills(legacy!, mapping, path.join(dir, "journal.jsonl")))}\n`);
  } else if (command === "resolve-restore") {
    // The owner has checked the journal. A journal that no longer holds the kill finished the restore on disk: record its
    // completion. One that still holds it never loosened: record the failure. Either pairs the intent, so the gateway starts.
    const [iss, session] = args;
    if (!iss || !session) die("usage: resolve-restore ISS SESSION");
    const config = readConfig(process.env, false);
    const { policy, sha256 } = loadGatewayPolicy(config.policyFile, config.policySha256, { imageDigest: config.imageDigest, hookTokenEnv: new Set(config.hookTokens.keys()), mcpToken: config.mcpToken !== null });
    const state = openState(config.stateDir, { ...policy.records, now: Date.now });
    if (Date.now() < state.records.lastTime) die("the clock is behind the last record");
    const start = { kind: "start" as const, event: "offline", volume: state.volumeId, image: config.imageDigest, policy: sha256, torn: state.records.torn ?? null };
    const event = resolveRestore(state.records, state.journal, iss!, session!, start);
    state.records.close();
    process.stdout.write(`${JSON.stringify({ event: `blacksand_gateway.${event}`, iss, session })}\n`);
  } else if (command === "resolve-resume") {
    // The same rule as resolve-restore, for an issuer resume (addendum §6 "Offline init only").
    const [iss] = args;
    if (!iss || args.length !== 1) die("usage: resolve-resume ISS");
    const config = readConfig(process.env, false);
    const { policy, sha256 } = loadGatewayPolicy(config.policyFile, config.policySha256, { imageDigest: config.imageDigest, hookTokenEnv: new Set(config.hookTokens.keys()), mcpToken: config.mcpToken !== null });
    const state = openState(config.stateDir, { ...policy.records, now: Date.now });
    if (Date.now() < state.records.lastTime) die("the clock is behind the last record");
    const start = { kind: "start" as const, event: "offline", volume: state.volumeId, image: config.imageDigest, policy: sha256, torn: state.records.torn ?? null };
    const event = resolveResume(state.records, state.journal, iss!, start);
    state.records.close();
    process.stdout.write(`${JSON.stringify({ event: `blacksand_gateway.${event}`, iss })}\n`);
  } else if (command === "serve") {
    await serve();
  } else die(`unknown command ${command}`);
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}

/**
 * `serve`: the environment and policy checks before any bind, the state checks after the binds and before anything is served
 * (startGateway, run fix F1), the stdio-v1 ready line after all of them, SIGTERM through lifecycle.ts.
 */
async function serve(): Promise<void> {
  let life = createLifecycle({ role: "gateway", mode: "production" });
  try {
    // The environment first without TLS, since only the policy says whether a listener needs it.
    const config = readConfig(process.env, false);
    const hookEnvs = new Set(config.hookTokens.keys());
    let loaded: ReturnType<typeof loadGatewayPolicy>;
    try {
      loaded = loadGatewayPolicy(config.policyFile, config.policySha256, { imageDigest: config.imageDigest, hookTokenEnv: hookEnvs, mcpToken: config.mcpToken !== null });
    } catch (error) {
      throw new Fatal(error instanceof PolicyError && /not the pinned/.test(error.message) ? "pin_mismatch" : "invalid_config", (error as Error).message);
    }
    const { policy, sha256 } = loaded;
    // No standing egress is the cluster's shape (addendum §3: `standing: null`).
    life = createLifecycle({ role: "gateway", mode: policy.standing ? "production" : "cluster" });
    // TLS is selected solely by `tls === true`, on TCP and Unix binds alike (addendum §2).
    if (policy.binds.some((b) => b.tls) && !config.tls) throw new Fatal("invalid_config", "a TLS listener needs BLACKSAND_TLS_CERT_FILE and BLACKSAND_TLS_KEY_FILE");
    const gateway = await startGateway({ config, policy, policySha256: sha256 });
    // The supervisor's view follows the gateway's own health (round 1 A6): unavailable until standing egress has acknowledged the
    // snapshot, while the records or the state are failing, or while the channel is down; ready again when that clears. The
    // lifecycle writes a line only on a transition, so a one-second look is enough.
    life.onSigterm({ close: () => (clearInterval(watch), gateway.close()), timeoutMs: SHUTDOWN_TIMEOUT_MS });
    const report = (): void => {
      const h = gateway.health();
      if (h.ready) life.emitReady({ policySha256: sha256, listeners: gateway.binds.map((b) => b.id) });
      else life.emitUnavailable({ code: h.code! });
    };
    // How often the supervisor's readiness is recomputed from the gateway's health.
    const watch = setInterval(report, 1000);
    report();
  } catch (error) {
    life.fatal(fatalCode(error));
  }
}
