// What the package exports to a program that starts the gateway in its own process. The runner's signer is its own entry,
// "@blacksand/gateway/ed25519-jwt", and the policy loader is also "@blacksand/gateway/policy".
export { startGateway } from "./server.ts";
export type { GatewayServer, StartOptions } from "./server.ts";
export { readConfig } from "./config.ts";
export type { GatewayConfig } from "./config.ts";
export { initState } from "./state.ts";
export { loadGatewayPolicy, validatePolicy } from "./policy.ts";
export type { GatewayPolicy, LoadContext } from "./policy.ts";
export type { Receipt } from "./runs.ts";
