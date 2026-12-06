// The gateway's declarative policy: which tools and models a run may use, and how much. The policy is the caller's file. The
// gateway is told where it is and enforces it; policy.example.json beside this package shows its shape.
import fs from "node:fs";

export interface GatewayPolicyTool {
  effect: "allow" | "deny";
  /** Named in the refusal a denied tool gets. */
  risk: "low" | "medium" | "high" | "critical";
  /** For people who read the policy. The gateway does not use either. */
  displayName?: string;
  description?: string;
}

export interface GatewayPolicy {
  policyId: string;
  /** The file's own version label. The gateway does not read it. */
  version?: string;
  /** Requests one run may send to /mcp, of any method, allowed or refused. */
  maxCallsPerRun: number;
  /** LLM calls one run may make. */
  maxLlmCallsPerRun: number;
  /** The most output tokens one LLM call may ask for. A call must say how many it wants. */
  maxOutputTokensPerCall: number;
  allowedModels: string[];
  tools: Record<string, GatewayPolicyTool>;
}

/** What one run has used of the policy's per-run limits, and when its token expires (seconds since the epoch). */
export interface RunBudget {
  tools: number;
  llm: number;
  expiresAt: number;
}

/**
 * Read and check a policy file. The path is the argument, or BLACKSAND_POLICY_FILE. It is the only one tried: if it cannot be read
 * the caller fails, and no other policy is used in its place. Fields the gateway does not know are kept as they are and ignored.
 */
export function loadGatewayPolicy(file?: string): GatewayPolicy {
  const named = file ?? process.env.BLACKSAND_POLICY_FILE?.trim();
  if (!named) throw new Error("no gateway policy is named: pass its path or set BLACKSAND_POLICY_FILE");
  if (!fs.existsSync(named)) throw new Error(`gateway policy not found (looked in ${named})`);
  const policy = JSON.parse(fs.readFileSync(named, "utf8")) as GatewayPolicy;
  const positive = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && value > 0;
  if (
    typeof policy.policyId !== "string" ||
    !positive(policy.maxCallsPerRun) ||
    !positive(policy.maxLlmCallsPerRun) ||
    !positive(policy.maxOutputTokensPerCall) ||
    !Array.isArray(policy.allowedModels) ||
    typeof policy.tools !== "object" ||
    policy.tools === null
  ) {
    throw new Error(`gateway policy ${named} is missing a required field`);
  }
  return policy;
}

/** The message a refused tools/call carries. A caller may quote it, so it is written in one place. */
export function toolDeniedMessage(name: string, rule: GatewayPolicyTool | undefined): string {
  return rule?.effect === "deny" ? `Blacksand policy denied high-risk tool "${name}" (${rule.risk})` : `Tool "${name}" is not in this run's allowed tools`;
}
