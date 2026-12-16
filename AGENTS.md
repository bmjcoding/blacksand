# Blacksand Agent Instructions

## Skills

Task-specific playbooks live under `.agents/skills/`:
- `.agents/skills/t3-rule-drift/SKILL.md` — diagnose and fix `blacksand-t3` rule drift from a `dr_<id>` capsule.

## Repository Invariants

- **Never push to `main`:** Work on feature/fix branches (`feat/*`, `fix/*`, `chore/*`, `docs/*`). Merges to `main` require the owner's hardware key (ADR 0005).
- **No vendored version commits:** Floating vendored tools (such as `blacksand-t3`, ADR 0006) advance locally without committing version bumps to `main`. Only open a PR when strip rules, security gates, `lib/known-hosts.txt`, or a signed floor/policy mode must change. A rule change that strands a signed floor (`t3 check --floor` fails) raises that floor in the same PR, with `t3 upgrade --channel <channel> --ref <tag> --no-install`, the only writer of `pin.json`.
- **Security gates never auto-relax:** Never add unfamiliar hosts to `lib/known-hosts.txt` or loosen telemetry/CSP/egress rules without explicit maintainer approval.
- **Fast tests stay fast:** Keep `npm test` under its 10 s fast-tier budget; put slow git/subprocess tests in `*.deep.test.*`. Always run `npm run typecheck` and `npm test` before finishing.
