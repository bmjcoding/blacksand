// Copied to apps/web/src/components/sidebar/ in a stripped upstream checkout and run there
// (rules update-steps/*): the sidebar's update button says the update is building and which
// step it's in, keeps upstream's ready text, and a failed build's toast shows the step it
// stopped in; Settings' version row, Update everything and the startup error screen say
// building too.
import type { DesktopBridge, DesktopUpdateActionResult, DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { showBootError } from "../../lib/bootError";
import { resolveLocalVersionStatusLabel } from "../settings/ConnectionsSettings.logic";
// No test renders Settings' About panel; its button labels are a plain map in the source.
import settingsPanels from "../settings/SettingsPanels.tsx?raw";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { SidebarUpdatePill, downloadLocalUpdate } from "./SidebarUpdatePill";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(null, mocks.subscribe, () => mocks.update),
}));
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => ({ hasUpdates: false, summary: "Update everything", version: null, providerCount: 0, rows: [], restarts: [] }),
}));

const STRICT = "Could not build update (applying strip rules): 1 strict rule(s) no longer match upstream. Nothing was installed.";

function update(overrides: Partial<DesktopUpdateState>): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.1.8-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.1.8-nightly.2",
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    ...overrides,
  };
}

const publish = (state: DesktopUpdateState) =>
  act(() => {
    mocks.update = state;
    mocks.notify();
  });

const showsButton = (name: string) => expect.element(page.getByRole("button", { name, exact: true })).toBeInTheDocument();

describe("blacksand update steps in the sidebar", () => {
  it("names the step a build is in, then upstream's ready text", async () => {
    mocks.update = update({ status: "downloading", downloadPercent: 27, downloadStep: "installing dependencies" });
    await using _screen = await render(<SidebarUpdatePill />);
    await showsButton("Building update: installing dependencies (27%)");

    await publish(update({ status: "downloading", downloadPercent: 32, downloadStep: "typechecking" }));
    await showsButton("Building update: typechecking (32%)");

    // An older CLI names no step.
    await publish(update({ status: "downloading", downloadPercent: 40, downloadStep: null }));
    await showsButton("Building update (40%)");
    await publish(update({ status: "downloading", downloadPercent: 50 }));
    await showsButton("Building update (50%)");
    expect(document.body.textContent).not.toMatch(/Downloading/);

    await publish(update({ status: "downloaded", downloadedVersion: "0.1.8-nightly.2", downloadPercent: 100, downloadStep: "done", canRetry: true }));
    await showsButton("Update 0.1.8-nightly.2 downloaded. Click to restart and install.");
  });

  it("shows a failed build's step and reason in its toast", async () => {
    const failed = update({ status: "available", message: STRICT, errorContext: "download", canRetry: true });
    const result: DesktopUpdateActionResult = { accepted: true, completed: false, state: failed };
    const bridge = { downloadUpdate: async () => result } as unknown as DesktopBridge;
    const toasts: Array<[string, string]> = [];
    expect(await downloadLocalUpdate(bridge, { notifyDownloaded: true, reportError: (title, description) => toasts.push([title, description]) })).toBe(false);
    expect(toasts).toEqual([["Update failed", STRICT]]);
  });

  it("says building in Settings' version row and update button", () => {
    expect(resolveLocalVersionStatusLabel(update({ status: "downloading", downloadPercent: 27, downloadStep: "installing dependencies" }))).toBe(
      "Building update 0.1.8-nightly.2",
    );
    expect(resolveLocalVersionStatusLabel(update({ status: "downloading", availableVersion: null }))).toBe("Building update");
    expect(settingsPanels).toContain('downloading: "Building…",');
    expect(settingsPanels).not.toContain('"Downloading…"');
  });

  it("says building in Update everything", async () => {
    await using _screen = await render(
      <SidebarUpdateCapsule
        run={{ localVersion: "0.1.8-nightly.2", phase: "servers", restartAt: null, machines: [] }}
        local={{ status: "downloading", percent: 27 }}
        icon={null}
      />,
    );
    const capsule = page.getByRole("button", { name: "Building 27%", exact: true });
    await expect.element(capsule).toBeInTheDocument();
    await userEvent.click(capsule);
    await expect.element(page.getByText("building 27%", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toMatch(/downloading/i);
  });

  it("says building on the startup error screen", async () => {
    const shell = document.createElement("div");
    shell.id = "boot-shell";
    document.body.append(shell);
    const bridge = {
      getUpdateState: async () => update({ status: "downloading", downloadPercent: 27, downloadStep: "installing dependencies" }),
      onUpdateState: () => () => {},
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    Object.assign(window, { desktopBridge: bridge });
    try {
      showBootError(new Error("boom"));
      await expect.element(page.getByRole("button", { name: "Building update (27%)", exact: true })).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(window, "desktopBridge");
      shell.remove();
    }
  });
});
