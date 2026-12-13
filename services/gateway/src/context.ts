// What every data-plane module is handed: the loaded policy and its pins, run admissions, the journal and records, grant custody,
// the clock, the checked resolver, and the bearers the gateway holds for MCP and hooks. One object, built once by server.ts.
import type { GrantStore } from "./grants.ts";
import type { Journal } from "./journal.ts";
import type { GatewayPolicy } from "./policy.ts";
import type { Records } from "./records.ts";
import type { RunRegistry } from "./runs.ts";
import type { AddressRules, Resolve } from "./transport.ts";

export interface Gateway {
  policy: GatewayPolicy;
  policySha256: string;
  imageDigest: string;
  runs: RunRegistry;
  journal: Journal;
  records: Records;
  grants: GrantStore;
  now: () => number;
  /** The policy's resolvers, answering only through the checked transport's rules. */
  resolve: Resolve;
  /** Address rules for public destinations, and for destinations the policy marks internal. */
  rules: { public: AddressRules; internal: AddressRules };
  secrets: {
    mcpToken: string | null;
    /** Hook bearers by hook id. */
    hookTokens: ReadonlyMap<string, string>;
  };
  /** Test seam: the roots that replace the system ones for vendor and JWKS destinations. Null in the service (system roots). */
  upstreamCa: Buffer | null;
  /** The installation CA bundle (PEM) for internal destinations that pin a private root; null for the defaults. */
  readCa: (file: string) => Buffer;
}
