# Upstream rules and drift

> **Applies to:** every build, macOS and Linux. Code: `tooling/blacksand-t3/lib/rules.mjs`,
> `tooling/blacksand-t3/lib/features.mjs`, `tooling/blacksand-t3/lib/strip-engine.mjs`,
> `tooling/blacksand-t3/lib/drift.mjs`. Tests:
> `tooling/blacksand-t3/test/strip-rules.test.mjs`,
> `tooling/blacksand-t3/test/build-strip-engine.test.mjs`,
> `tooling/blacksand-t3/test/app-rules.test.mjs`,
> `tooling/blacksand-t3/test/app-stock-guidance.test.mjs`.

Each rule is a small source edit, tied to an anchor in the code, that the build applies
to every upstream checkout. The rule states how many times its anchor must match. What
happens when upstream moves that code depends on the kind of rule.

## Strict rules and feature rules

- **Strict rules stop the update when they fail, and the installed build stays.** They
  cover privacy, identity, the updater, the CSP and stock-T3 guidance. Every rule is
  strict unless `tooling/blacksand-t3/lib/features.mjs` says otherwise.
- **Feature rules are grouped into features in `tooling/blacksand-t3/lib/features.mjs`.** They
  cover the look, the usage-limits fix, Muse's usage limits, host update requests, the
  PDF preview, the update-track note and the privacy text. If a feature rule stops matching or stops
  compiling, the build leaves out that whole feature, plus any feature that requires
  it, and installs anyway. Upstream's own code runs in its place until someone updates
  the rule.

Stock-T3 guidance is handled in three steps. Every command or link the app runs, copies or
opens has its own exact per-file rule, so a refactor of it (a command built from parts,
say) stops the update; so does every change that is more than a rewrite: a refused
service install, another command, removed setup steps. `stock/own-t3` then rewrites a
whole, plain `npx t3 …` (or `npx t3@<tag>`, `npx t3@${a.b}`, `pnpm dlx t3 …`) in shipped
guidance prose to the `t3` command blacksand-t3 installs. It leaves upstream's tests and
comments alone, and any other form as it is. Then one last strict rule, `stock/no-stock-guidance`, fails
the build if any text that sends you to stock T3 is left. That text includes `npx t3 …`,
`t3@latest`, t3.codes downloads and installers, pingdotgg's GitHub releases and "update
manually". If upstream adds new stock wording the rewrite doesn't cover, updates stay at
the last good pin until a rule replaces that wording.

## Kinds of rule, and the convergence check

Each rule is one of three kinds:

- **Protection:** privacy, the updater, the CSP, stock guidance, removed features. A
  protection rule is never removed because upstream "improved" the code it changes.
- **Identity:** the name, icon, data directory and looks.
- **Ahead of upstream:** a fix upstream doesn't have yet. Its comment starts "Ahead of
  upstream:" and names what upstream still lacks.

At each port, for every ahead rule whose upstream code changed, apply every rule except
that rule's group, and run its own stripped tests (`test/stripped/`) against upstream's
code. If they pass, upstream has caught up: propose deleting the rule. If they fail,
update its comment with what upstream still lacks.

## Both releases during a port

A port's rules reach `main` before the pin moves. Until then, each Mac's self-update and
the evaluator's baseline build the old pin with the new rules, so the rules must apply
to both releases. Keep both shapes of a changed anchor (`shapes(...)`), and give a rule
whose file is new in the release a `missingAt` naming the old pin's commit. An anchor new in
the release names the old pin's file in its edit's `absentIn` (the file's SHA-256); one of the
old pin's that the release removed names the release's file there. Code the release removed,
which the old pin still has (uncalled, after the rules), is no reason for an `absent` rule to
fail: its `leftIn` names the old pin's file, which it skips only while that file is exactly
the audited one (`tooling/blacksand-t3/test/fixtures/pin-file-digests.json` holds every
digest named). Once the new pin is committed, a small cleanup removes everything that served
only the old pin.

The evaluator pins only a release that its strict rules apply to. So a machine that
follows the pin doesn't meet a strict rule that fails. If a strict rule fails anyway,
the update stops. On a track built without a pin, the update runs the rules first. It
falls back to the newest release, up to 5 back, that still works. If none works, the
machine stays on the installed build and says why.

## What the rules change

The rules remove what [privacy](../security/privacy.md) lists. They also give the app
its own name, bundle ID and data directory. The name is T3 Code (blacksand). The icon
is upstream's T3, with a blacksand backdrop behind it: a night sky, a moonlit silver dune,
and the blacksand mark, smoked dark and glowing, behind the T3. The sidebar logo is
upstream's too, with a muted "blacksand" centred under it, which keeps the header
row narrow. Two touches follow whichever
theme you pick: a version stamp and accent text selection. Each has its own switch
in **Settings → Appearance → Interface**. The send button is upstream's.

On nightly builds, the sidebar header shows Blacksand artwork instead of upstream's
starry sky: a monochrome desert night, with dunes along the bottom and the blacksand
mark set darkly into the sky, glowing, centred behind the two-line "T3 Code / blacksand"
label. It follows the label rather than a fixed spot, so it stays centred at any zoom: on
macOS the label starts after the traffic lights, which keep their size when you zoom. The send button
on nightly is filled with the same sky and stars, without the mark or the dunes.
The art fades into the sidebar like upstream's, in light mode and dark. It is
static, and it stays put when you resize the sidebar. **Settings → Appearance →
Environment identification** lists it as Blacksand artwork, next to upstream's
Version pill and None.

Blacksand adds no themes of its own. Use upstream's themes, or add a custom theme to
change the accent.

One mark runs through all of it: the approved logo set's mark, light on dark,
`tooling/blacksand-t3/lib/files/brand/mark-on-dark.svg`. The sidebar's sky and the icon draw
its path smoked: near-black (`#0b0b0c` at 90%) with a faint lighter edge, a shape set into
the sky rather than a light in it. Both give it the same glow, which one constant picks
(`GLOW` in `tooling/blacksand-t3/lib/icon-backdrop.mjs`): a moonlit silver halo past its
edges, as if lit from behind (`"halo"`), or its bridge bar lit like the old logo's sand
stream (`"bridge"`). Neither changes its shape. The README's header,
`docs/assets/blacksand-lockup-on-dark.svg` and `blacksand-lockup-on-light.svg`, is the same
set's lockup. All are unmodified copies; `tooling/blacksand-t3/lib/files/brand/README.md`
says where they come from. When the set changes, copy them again. The browser tab's icon is
the app icon scaled down, like upstream's.

`tooling/blacksand-t3/lib/icon-backdrop.mjs` lays out the backdrop. The build adds its parts
to upstream's Icon Composer bundle as layers behind the T3, so with Xcode 26 the icon is
Liquid Glass. Only the sky is glass; the mark and its glow are flat layers, so no glass edge
rims them. Icon Composer won't draw a blur from SVG (Xcode 27's `actool` and `ictool` soften
one only slightly), so the glow layer is a PNG,
`tooling/blacksand-t3/lib/files/icon-glow.png`, rendered from the same SVG the flat icons
draw. With a system tint the mark stays dark, black at half strength, and the glow drops to
a faint neutral white. The flat PNGs,
`tooling/blacksand-t3/lib/files/backdrop-*.png`, cover a build without Xcode 26, DMG
volumes, Linux, the startup splash and the browser tab: upstream's icons with the same
backdrop drawn behind the T3. When upstream changes its icons, or the backdrop, the mark or
`GLOW` changes, remake all of them, and the glow layer, with
`tooling/blacksand-t3/scripts/backdrop-icons.mjs`. It needs an unmodified checkout of the
pin, and refuses anything else before it writes a file: in a checkout the rules have run on,
the old backdrop would show through the new one. It runs anywhere Chrome or Chromium does,
in a page with no network, and its first lines say how.

## The build report

Every build writes a report (`tooling/blacksand-t3/lib/drift.mjs`). For each feature the build left out, the report lists the upstream commits and pull
requests that touched that feature's code. It shows the diff and highlights the lines
the rule hooked into. If upstream moved those lines, it also shows where they are now.
A strict failure gets its own report. That report lists which strict rules stopped the
update, and how to get updates going again.

Open the CLI diagnostic report with `blacksand t3 drift`. The app keeps only a
lightweight version stamp and change list. Next
to the report is its data (`<version>.json`). `blacksand t3 review` gathers it, with
upstream's commits, for an agent to read.

An update held for a rule to fix also writes a drift capsule, which an agent reads in
steps (`.agents/skills/t3-rule-drift/SKILL.md`): `blacksand t3 drift show`, `drift rule`
and `drift file`. Each answer keeps Blacksand's own fields (`host`) apart from upstream's
text (`guest`, marked `tainted` and capped in size). `host.typecheck` is `not_run` when
the final stripped configuration wasn't typechecked: a strip rule or the pnpm pin
stopped the build first, sometimes after a typecheck that left optional features out.
No type errors then means unknown, not clean, and `check --build` finds out.
`drift file --source` reads any upstream file at the capsule's commit (up to 4 MiB,
from what the local mirror already holds), for a type error in a file the capsule
doesn't hold.

## Fixing a rule

For a worktree, use its own CLI and follow the [drift playbook](../../../../.agents/skills/t3-rule-drift/SKILL.md).
Follow the changed code through its callers, background actions and fallbacks before
selecting an anchor. Use a [single verification](../building/pipeline.md#diagnosing-a-failed-verification)
for a floating release with a known tag and SHA. The individual commands below
remain available for diagnosis and manual review.

1. Run `blacksand t3 drift` to see what upstream changed.
2. Update the anchor in `tooling/blacksand-t3/lib/rules.mjs`. `blacksand t3 check` dry-runs
   the rules against the pinned release, or against any release with `--ref`, so you
   can try a change without building. `blacksand t3 check --build` also builds, scans
   and smoke-tests the release, without installing it.
3. Run `blacksand t3 check --floor`. A rule change can leave a signed floor in
   `pin.json` that the rules no longer fit, and a fresh install builds the floor. If a
   floor fails (exit 3), raise it in the same change with
   `blacksand t3 upgrade --channel <channel> --ref <tag> --no-install`, the only writer
   of `pin.json`. That applies to a floating channel whose rules need a fix: a held
   channel's floor, or a security failure, is a maintainer's call. `upgrade` keeps a
   hold's reason, changes a held channel only when `--channel` names it, and won't
   lower a floor without `--allow-downgrade`. The pre-push hook runs `check --floor`
   when a push changes what `check` evaluates.
4. Commit the change, signed. The rules are a repository file, so a change reaches a
   machine only with the owner's signature.

New stock-T3 wording that `stock/own-t3` doesn't rewrite needs a rule that replaces it.
Place that rule before `stock/own-t3` in `tooling/blacksand-t3/lib/rules.mjs`.

During a port the rules fit both the pinned release and the new one (see "Both releases
during a port" above); after the cleanup, only the pin. Two `absent` rules catch text no rule replaced: `stock/no-stock-guidance` is strict and
stops the update; `web/privacy-text-none-left` (a usage-data claim, or a link to T3's
privacy policy) belongs to the optional `privacy-text` feature, so a match leaves that
feature out and reports it, and the build still installs with upstream's privacy wording.
