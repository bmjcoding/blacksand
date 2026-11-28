// Copied to apps/server/src/ in a stripped upstream checkout and run there (rules
// server/analytics-noop-layer, server/analytics-defaults, provider/automatic-updates and
// provider/one-update-runner): the server is built with a no-op analytics service, upstream's
// analytics defaults name no ingest key or host and leave it off, and the server's lifetime
// holds one provider update runner that every socket shares. Read from the stripped source,
// as the build ships it.
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => NodeFs.readFileSync(NodePath.join(import.meta.dirname, file), "utf8");

describe("blacksand: the server's analytics and its update runner", () => {
  it("builds a no-op analytics service, never upstream's", () => {
    const server = read("server.ts");
    expect(server).not.toMatch(/AnalyticsService\.layer\b/);
    expect(server).toMatch(/Layer\.succeed\(\s*AnalyticsService\.AnalyticsService,\s*AnalyticsService\.AnalyticsService\.of\(\{/);
    expect(server).toMatch(/record: \(\) => Effect\.succeed\(false\)/);
  });

  it("leaves analytics off by default, with no ingest key or host", () => {
    const analytics = read("telemetry/AnalyticsService.ts");
    expect(analytics).not.toMatch(/phc_[A-Za-z0-9]+/);
    expect(analytics).not.toMatch(/https:\/\/(?:us\.i\.posthog\.com|ingest\.t3\.codes)/);
    // The variable is optional, and without it, enabledByDefault decides.
    expect(analytics).not.toMatch(/const enabledByDefault = !isCiEnvironment\(hostEnvironment\);/);
    expect(analytics).toContain("const enabledByDefault = false && !isCiEnvironment(hostEnvironment);");
  });

  it("holds one update runner for the server's lifetime, which every socket takes", () => {
    const server = read("server.ts");
    // Built once, beside the automatic updates; the routes provide none of their own.
    expect(server.match(/ProviderMaintenanceRunner\.layer\b/g)).toHaveLength(1);
    expect(server).toContain("Layer.provideMerge(ProviderMaintenanceRunner.layer.pipe(Layer.provideMerge(layerOrchestrationApplication)))");
    const ws = read("ws.ts");
    expect(ws).not.toMatch(/ProviderMaintenanceRunner\.layer\b/);
    expect(ws).toContain("const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;");
    expect(ws).toMatch(/Layer\.succeed\(\s*ProviderMaintenanceRunner\.ProviderMaintenanceRunner,\s*providerMaintenanceRunner,?\s*\)/);
  });
});
