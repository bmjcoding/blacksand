// Entry point for the Blacksand gateway as its own service: the environment in, a listening gateway out. README.md beside this
// package lists every variable.
import os from "node:os";
import path from "node:path";
import { loadGatewayPolicy } from "./policy.ts";
import { startBlacksandGateway } from "./server.ts";

const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const required = (name: string): string => {
  const value = optional(name);
  if (!value) {
    process.stderr.write(`blacksand-gateway: ${name} is required\n`);
    process.exit(1);
  }
  return value;
};

const killStateFile = optional("BLACKSAND_KILL_STATE_FILE") ?? path.join(os.tmpdir(), "blacksand", "kills.jsonl");
const idleMs = Number(process.env.BLACKSAND_LLM_IDLE_TIMEOUT_MS ?? "");

const gateway = await startBlacksandGateway({
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? "4700"),
  controlToken: required("BLACKSAND_CONTROL_TOKEN"),
  upstreamMcpUrl: required("BLACKSAND_UPSTREAM_MCP_URL"),
  upstreamMcpToken: optional("BLACKSAND_UPSTREAM_MCP_TOKEN"),
  upstreamLlmBaseUrl: process.env.VERCEL_AI_GATEWAY_URL ?? "https://ai-gateway.vercel.sh/v4/ai",
  aiGatewayApiKey: process.env.AI_GATEWAY_API_KEY ?? "",
  jwksUrl: required("BLACKSAND_JWKS_URL"),
  tokenIssuer: required("BLACKSAND_TOKEN_ISSUER"),
  tokenAudience: optional("BLACKSAND_TOKEN_AUDIENCE"),
  policy: loadGatewayPolicy(required("BLACKSAND_POLICY_FILE")),
  killStateFile,
  otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  region: process.env.AWS_REGION ?? "us-east-2",
  ...(Number.isFinite(idleMs) && idleMs >= 1_000 ? { llmIdleTimeoutMs: idleMs } : {}),
});

process.stdout.write(
  `${JSON.stringify({ at: new Date().toISOString(), level: "info", event: "blacksand_gateway.listening", port: gateway.port, protocol: "2026-07-28", authScheme: "ed25519-jwks", killStateFile })}\n`,
);

let stopping = false;
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  void gateway.close().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
