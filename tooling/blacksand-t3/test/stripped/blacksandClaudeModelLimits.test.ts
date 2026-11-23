// Copied to apps/server/src/provider/ in a stripped upstream checkout and run there
// (rules provider/claude-usage-model-name, provider/claude-usage-unified-windows,
// provider/claude-usage-scoped-selector).
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";
import {
  claudeRateLimitEventToUpdate,
  claudeScopedLimitNamesForModel,
  windowLimitsModel,
} from "./claudeUsageLimits.ts";

// Real events from a Claude CLI on a Fable turn: one typed seven_day, one typed by the bucket.
const weeklyEvent = {
  status: "allowed",
  resetsAt: 1795100400,
  rateLimitType: "seven_day",
  overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled",
  isUsingOverage: false,
  unifiedWindows: {
    seven_day: { utilization: 0.63, resetsAt: 1795100400, status: "allowed" },
    seven_day_overage_included: { utilization: 0.27, resetsAt: 1795100400, status: "allowed" },
  },
};
const bucketEvent = {
  status: "allowed_warning",
  resetsAt: 1795100400,
  rateLimitType: "seven_day_overage_included",
  utilization: 0.91,
  overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled",
  isUsingOverage: false,
  surpassedThreshold: 0.75,
  unifiedWindows: {
    seven_day: { utilization: 0.54, resetsAt: 1795100400, status: "allowed" },
    seven_day_overage_included: { utilization: 0.27, resetsAt: 1795000000, status: "allowed" },
  },
  overageEnabled: false,
};
const resetsAt = new Date(1795100400 * 1000).toISOString();

const rows = (info: unknown, model: string | null | undefined, probed?: string) =>
  claudeRateLimitEventToUpdate(info as never, claudeScopedLimitNamesForModel({ overageIncluded: probed }, model))?.windows.map(
    (w) => [w.id, w.label, Math.round(w.usedPercent), w.resetsAt],
  );

describe("blacksand Claude model limits", () => {
  it("shows Weekly and Weekly · Fable from a Fable turn's seven_day event", () => {
    expect(rows(weeklyEvent, "claude-fable-5-2")).toEqual([
      ["seven_day", "Weekly", 63, resetsAt],
      ["seven_day_fable", "Weekly · Fable", 27, resetsAt],
    ]);
  });
  it("adds no Fable row for an Opus turn whose event has no bucket", () => {
    const opus = { ...weeklyEvent, unifiedWindows: { seven_day: weeklyEvent.unifiedWindows.seven_day } };
    expect(rows(opus, "claude-opus-5-5")).toEqual([["seven_day", "Weekly", 63, resetsAt]]);
  });
  it("never names the bucket after another model: on Opus (a steer, a subagent) it's dropped", () => {
    expect(rows(weeklyEvent, "claude-opus-5-5")).toEqual([["seven_day", "Weekly", 63, resetsAt]]);
    expect(rows(bucketEvent, "claude-sonnet-5-5")).toEqual([["seven_day", "Weekly", 54, resetsAt]]);
  });
  it("shows the Fable row from an event typed by the bucket, its own reading over unifiedWindows'", () => {
    expect(rows(bucketEvent, "claude-fable-5-2")).toEqual([
      ["seven_day", "Weekly", 54, resetsAt],
      ["seven_day_fable", "Weekly · Fable", 91, resetsAt],
    ]);
  });
  it("lets a probed name win over the session's model", () => {
    expect(claudeScopedLimitNamesForModel({ overageIncluded: "Fable" }, "claude-opus-5-5")).toEqual({ overageIncluded: "Fable" });
    expect(rows(weeklyEvent, "claude-opus-5-5", "Fable")).toEqual([
      ["seven_day", "Weekly", 63, resetsAt],
      ["seven_day_fable", "Weekly · Fable", 27, resetsAt],
    ]);
  });
  it("keeps upstream's drop when no model is known", () => {
    expect(rows(weeklyEvent, null)).toEqual([["seven_day", "Weekly", 63, resetsAt]]);
    expect(rows(bucketEvent, undefined)).toEqual([["seven_day", "Weekly", 54, resetsAt]]);
  });
  it("names it Fable for every Fable id form, and nothing else", () => {
    const name = (model: string) => claudeScopedLimitNamesForModel({ overageIncluded: undefined }, model).overageIncluded;
    for (const fable of ["claude-fable-5-2", "fable", "fable[1m]", "us.anthropic.claude-fable-5-2-v1:0", "claude-fable@20261101"]) {
      expect(name(fable)).toBe("Fable");
    }
    for (const other of [
      "claude-opus-5-5[1m]",
      "claude-3-5-sonnet-20241022",
      "claude-3-5-haiku-20241022",
      "custom-deployment",
      "fabled-model",
      "arn:aws:bedrock:region:account:application-inference-profile/abc",
    ]) {
      expect(name(other)).toBeUndefined();
    }
  });
  it("blocks Fable, not Opus, when the Fable row is spent", () => {
    const spent = claudeRateLimitEventToUpdate(
      { ...weeklyEvent, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: 1795100400 } } } as never,
      claudeScopedLimitNamesForModel({ overageIncluded: undefined }, "claude-fable-5-2"),
    )!.windows.find((w) => w.id === "seven_day_fable")!;
    expect(spent.usedPercent).toBe(100);
    expect(windowLimitsModel(spent, "claude-fable-5-2")).toBe(true);
    expect(windowLimitsModel(spent, "claude-opus-5-5")).toBe(false);
  });
  it("picks models as the row says: a spent Fable row limits Fable only; a spent Weekly limits all", () => {
    const now = Date.parse("2026-11-18T00:00:00.000Z");
    const later = "2099-01-01T00:00:00.000Z";
    const claude = (id: string) =>
      ({ driver: "claudeAgent", usageLimits: { windows: [{ id, kind: "weekly", label: id, usedPercent: 100, resetsAt: later }] } }) as never;
    expect(exhaustedUsageWindow(claude("seven_day_fable"), now, "claude-opus-5-5")).toBeUndefined();
    expect(exhaustedUsageWindow(claude("seven_day_fable"), now, "claude-sonnet-5-5")).toBeUndefined();
    expect(exhaustedUsageWindow(claude("seven_day_fable"), now, "claude-fable-5-2")?.id).toBe("seven_day_fable");
    expect(exhaustedUsageWindow(claude("seven_day"), now, "claude-opus-5-5")?.id).toBe("seven_day");
    expect(exhaustedUsageWindow(claude("seven_day"), now, "claude-fable-5-2")?.id).toBe("seven_day");
  });
});
