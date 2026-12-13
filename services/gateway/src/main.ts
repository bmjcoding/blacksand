// The gateway as a service: `node src/main.ts [serve]`, plus the owner's offline tools. README.md beside this package lists every
// input. Nothing has a default: the environment names the policy and its digest, the state directory and the image identity.
//
//   node src/main.ts serve                      read the environment, verify everything, listen
//   node src/main.ts init                       offline: create a new state directory (refuses a non-empty one)
//   node src/main.ts archive SEQ DEST LINE_BYTES offline: move whole record segments up to SEQ to DEST
//   node src/main.ts migrate-kills LEGACY MAP   offline: import a legacy kills.jsonl under an owner-verified prefix→issuer map
//   node src/main.ts resolve-restore ISS SESSION offline: pair an unfinished session restore with what the journal now holds
import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config.ts";
import { loadGatewayPolicy } from "./policy.ts";
import { resolveRestore } from "./runs.ts";
import { startGateway } from "./server.ts";
import { archiveRecords, initState, migrateLegacyKills, openState } from "./state.ts";

const die = (message: string): never => {
  process.stderr.write(`blacksand-gateway: ${message}\n`);
  process.exit(1);
};

const [command = "serve", ...args] = process.argv.slice(2);
try {
  if (command === "init") {
    const dir = process.env.BLACKSAND_STATE_DIR ?? die("BLACKSAND_STATE_DIR is required");
    if (!path.isAbsolute(dir)) die("BLACKSAND_STATE_DIR must be absolute");
    const { volumeId } = initState(dir);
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
  } else if (command === "serve") {
    // The environment first without TLS, since only the policy says whether a listener needs it.
    const env = process.env;
    const config = readConfig(env, false);
    const hookEnvs = new Set(config.hookTokens.keys());
    const { policy, sha256 } = loadGatewayPolicy(config.policyFile, config.policySha256, { imageDigest: config.imageDigest, hookTokenEnv: hookEnvs, mcpToken: config.mcpToken !== null });
    const needTls = Object.values(policy.listeners).some((l) => "port" in l && l.tls);
    if (needTls && !config.tls) die("a TLS listener needs BLACKSAND_TLS_CERT_FILE and BLACKSAND_TLS_KEY_FILE");
    const gateway = await startGateway({ config, policy, policySha256: sha256 });
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event: "blacksand_gateway.listening", policySha256: sha256, imageDigest: config.imageDigest, ports: gateway.ports })}\n`);
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      void gateway.close().then(() => process.exit(0));
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  } else die(`unknown command ${command}`);
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}
