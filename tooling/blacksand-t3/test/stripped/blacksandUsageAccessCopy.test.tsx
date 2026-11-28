// Copied to apps/web/src/components/usage/ in a stripped upstream checkout and run there (rules
// client/privacy-text-usage-access-label and usage/privacy-text-usage-access-reads): allowing an
// agent's usage access says what this build then reads. Muse's runs its own allowance command,
// which asks Meta with Muse's login; Grok's reads no sign-in; Claude's asks for no reset credits.
// The Usage dialog and the welcome page show the short label, a provider's switch the long one.
import { usageAccessReadsLabel } from "@t3tools/client-runtime/state/usage-access";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { UsageAccessReads } from "./UsageAccessReads";

describe("blacksand: what usage access reads", () => {
  it("the Usage dialog's label names Muse's allowance from Meta, and Grok's session history only", () => {
    expect(usageAccessReadsLabel("muse")).toBe("Session history, and Muse's allowance from Meta");
    expect(usageAccessReadsLabel("grok")).toBe("Session history");
    expect(usageAccessReadsLabel("claudeAgent")).toBe("Session history and sign-in");
  });

  it("a provider's switch says Muse's command asks Meta with Muse's login, and nothing asks for credits", () => {
    const text = (driver: string) => renderToStaticMarkup(<UsageAccessReads driver={driver as ProviderDriverKind} />);
    expect(text("muse")).toBe(
      "Reads its session history, and runs Muse&#x27;s own allowance command, which uses Muse&#x27;s login to ask Meta for your limits.",
    );
    expect(text("grok")).toBe("Reads its session history.");
    expect(text("claudeAgent")).toBe("Reads its session history, and its sign-in to match limits to your account.");
  });
});
