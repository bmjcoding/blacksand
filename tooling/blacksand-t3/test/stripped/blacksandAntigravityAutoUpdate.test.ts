// Copied to apps/server/src/provider/ in a stripped upstream checkout and run there
// (rule provider/antigravity-autoupdate-off): every Antigravity ACP process T3 starts, for each
// sign-in method, runs with AGY_CLI_DISABLE_AUTO_UPDATE=true (agy's documented value), whatever
// the instance's environment says.
import { describe, expect, it } from "vite-plus/test";

import {
  type AntigravityAuthConfig,
  type AntigravityProfile,
  buildAntigravityAcpSpawnInput,
} from "./antigravityAuthSupport.ts";

const profile: AntigravityProfile = {
  platform: "linux",
  geminiHome: "/t3/userdata/providers/antigravity/profile",
  acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
  tokenPath: "/t3/userdata/providers/antigravity/profile/antigravity-acp/acp_token.json",
  tempDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp/tmp",
  browserCommand: "managed-browser-helper",
};

describe("blacksand Antigravity auto-update", () => {
  it.each(["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"] as const)(
    "a %s process runs with AGY_CLI_DISABLE_AUTO_UPDATE=true",
    (authMethod) => {
      const auth: AntigravityAuthConfig = { authMethod, apiKey: "key", gcpProject: "project", gcpLocation: "us-central1" };
      const env =
        buildAntigravityAcpSpawnInput({
          installation: { executablePath: "/usr/bin/agy" },
          profile,
          cwd: "/project",
          baseEnv: { PATH: "/usr/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "0", agy_cli_disable_auto_update: "1" },
          auth,
        }).env ?? {};
      const switches = Object.entries(env).filter(([key]) => key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE");
      expect(switches).toEqual([["AGY_CLI_DISABLE_AUTO_UPDATE", "true"]]);
    },
  );
});
