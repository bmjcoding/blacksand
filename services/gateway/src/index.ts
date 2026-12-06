// What the package exports to a program that starts the gateway in its own process or reads what it serves. The Ed25519 module a
// token signer needs is its own entry, "@blacksand/gateway/ed25519-jwt", and the policy loader is also "@blacksand/gateway/policy".
export { startBlacksandGateway } from "./server.ts";
export type { BlacksandGatewayOptions, BlacksandGatewayServer } from "./server.ts";
export type { BlacksandGatewayAuditSnapshot, BlacksandGatewayUsage, GatewayAuditRecord, GatewayModelUsage } from "./audit.ts";
export type { GatewaySpan } from "./telemetry.ts";
export { loadGatewayPolicy, toolDeniedMessage } from "./policy.ts";
export type { GatewayPolicy, GatewayPolicyTool } from "./policy.ts";
