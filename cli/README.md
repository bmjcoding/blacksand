# Blacksand CLI (`cli/`)

The `blacksand` (and `bs`) CLI entry point, command registry, and core commands live here
(`k8s` is registered here from [substrates/kubernetes/](../substrates/kubernetes/README.md)).
The repo root [blacksand](../blacksand) launcher executes `cli/main.ts` directly with Node 24+
(native TypeScript type stripping, zero build step).

## Commands

| Command | Summary |
|---|---|
| `blacksand status` | Show what this machine runs and what discovery sees on it |
| `blacksand plan` | Propose steps that bring this machine to its config (applies nothing) |
| `blacksand verify` | Verify signed first-parent history and working tree |
| `blacksand t3 …` | Pass-through to `tooling/blacksand-t3/bin/t3` (`upgrade`, `update`, `check`, `drift`, `rollback`, …) |
| `blacksand merge [PR\|BRANCH]` | Land a signed PR or branch onto `main` with your hardware YubiKey (`--no-ff`, evil-merge check, push, and auto-delete remote & local branch unless `--keep-branch`) |
| `blacksand push` | Push a YubiKey-signed `main` commit (and optional signed tag) via `scripts/push-main.ts` |
| `blacksand k8s …` | Manage and run isolated Kubernetes sandboxes |

## Shell shims (`blacksand` / `bs`)

Symlink `~/.local/bin/blacksand` and `~/.local/bin/bs` to `<repo>/blacksand` so you can run
`bs merge 42`, `bs merge`, `bs push`, or `bs t3 upgrade` from any directory:

```sh
ln -sf /path/to/blacksand/blacksand ~/.local/bin/blacksand
ln -sf /path/to/blacksand/blacksand ~/.local/bin/bs
```
