// Which strip rules a build may leave out.
//
// A rule listed under a feature fails open: if upstream moves the code it hooks
// into, the build drops the whole feature (every rule in it, and every feature
// that requires it) and still installs. Every rule not listed here is strict:
// telemetry, phone-homes, CSP, supply-chain guards, stock execution barriers,
// app identity and the updater.

export const features = [
  {
    name: "parallel-build",
    label: "Parallel desktop build",
    description: "Builds the resource monitor and independent desktop bundles concurrently",
    rules: ["build/parallel-*"],
  },
  {
    name: "styles",
    label: "Blacksand styles",
    description: "blacksand.css for the desert night fade behind the sidebar header",
    rules: ["web/blacksand-css", "web/blacksand-css-import"],
  },
  {
    name: "wordmark",
    label: "blacksand in the sidebar logo",
    description: "A muted blacksand centred under upstream's T3 Code at the top of the sidebar",
    rules: ["web/blacksand-sidebar-name"],
  },
  {
    name: "night-sky",
    label: "Desert night sky",
    description: "On nightly builds, a monochrome desert night with the blacksand mark behind the sidebar header and in the send button, called Blacksand artwork in Settings → Appearance",
    rules: ["web/blacksand-night-sky-file", "web/blacksand-night-sky-mark", "web/blacksand-night-sky", "web/blacksand-artwork-label"],
    requires: ["styles"],
  },
  {
    name: "app-icon",
    label: "blacksand backdrop on the app icon",
    description: "Upstream's T3 with a night sky, a silver dune and the glowing blacksand mark behind it, in the Dock, Finder, launcher and splash, layered for Liquid Glass",
    rules: ["desktop/app-icon-*"],
  },
  {
    name: "stage-pins",
    label: "Pinned patched dependencies",
    description: "Builds the app when a dependency upstream patches has published a newer version than its patch",
    rules: ["desktop/stage-pin-patched"],
  },
  {
    name: "host-update-requests",
    label: "Update everything for SSH hosts",
    description: "Update everything includes SSH hosts and asks each one's blacksand-t3 updater to build the signed pin; without it, they need a manual update",
    rules: [
      "server/blacksand-host-update-file",
      "server/self-update-requests-host-build",
      "server/self-update-host-capability",
      "contracts/self-update-blacksand-host",
      "client/self-update-blacksand-host-queued",
      "web/self-update-blacksand-host*",
    ],
  },
  {
    name: "pdf-preview",
    label: "PDFs in the preview browser",
    description: "A PDF the preview browser opens shows in upstream's PDF viewer; without it, the CSP refuses upstream's embed and the page stays blank",
    rules: ["web/preview-pdf-viewer"],
  },
  {
    name: "linux-local-glibc",
    label: "Linux builds on newer systems",
    description: "A Linux build checks the folder it installs against this machine's glibc, not upstream's release ceiling (2.39)",
    rules: ["build/linux-glibc-*"],
  },
  {
    name: "claude-usage-limits",
    label: "Claude usage limits probe",
    description: "Unsets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC only on T3's short-lived Claude usage probe (keeping telemetry, error reporting, and auto-updates off, and keeping chat sessions in essential-traffic-only mode)",
    rules: ["provider/claude-usage-limits-probe"],
  },
  {
    name: "provider-update-advisories",
    label: "Local 4h-gated provider CLI update advisories",
    description: "Reads local provider-versions.json produced by blacksand-t3 under a 4h release-age gate so provider updates surface with zero boot egress",
    rules: ["provider/blacksand-provider-versions-*"],
  },
  {
    name: "download-progress",
    label: "Detailed download progress",
    description: "Shows build steps and package counts while preparing an update",
    rules: ["contracts/download-progress", "desktop/download-progress", "web/download-progress"],
  },
  {
    name: "update-drift-handoff",
    label: "Theme green ready button and amber rule-drift handoff",
    description: "Colors ready updates in theme green and adds an amber rule-drift confirmation popover that opens a worktree evaluation thread",
    rules: [
      "contracts/blacksand-evaluation-state",
      "desktop/blacksand-evaluation-listener",
      "web/blacksand-drift-popover-file",
      "web/blacksand-update-icon-states",
      "web/blacksand-sidebar-update-drift",
    ],
  },
];

const matches = (pattern, id) => (pattern.endsWith("*") ? id.startsWith(pattern.slice(0, -1)) : id === pattern);

/**
 * Maps each rule id in `rules` to its feature's name (strict rules are absent),
 * after checking the list above against them.
 */
export function featureIndex(rules) {
  const names = new Set(features.map((feature) => feature.name));
  const index = new Map();
  for (const feature of features) {
    for (const required of feature.requires ?? []) {
      if (!names.has(required)) throw new Error(`lib/features.mjs: ${feature.name} requires unknown feature ${required}`);
    }
    for (const pattern of feature.rules) {
      const hits = rules.filter((rule) => matches(pattern, rule.id));
      if (!hits.length && !pattern.endsWith("*")) throw new Error(`lib/features.mjs: ${feature.name} lists unknown rule ${pattern}`);
      for (const rule of hits) {
        const other = index.get(rule.id);
        if (other && other !== feature.name) throw new Error(`lib/features.mjs: ${rule.id} is in both ${other} and ${feature.name}`);
        index.set(rule.id, feature.name);
      }
    }
  }
  return index;
}

export const featureByName = (name) => features.find((feature) => feature.name === name);

/** Adds every feature that requires one in `skipped`, transitively, with why. */
export function skipDependents(skipped) {
  for (let grew = true; grew; ) {
    grew = false;
    for (const feature of features) {
      if (skipped.has(feature.name)) continue;
      const missing = (feature.requires ?? []).find((name) => skipped.has(name));
      if (missing) {
        skipped.set(feature.name, { reason: "requires", requires: missing });
        grew = true;
      }
    }
  }
  return skipped;
}
