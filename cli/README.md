# Blacksand CLI (`cli/`)

The `blacksand` (and `bs`) CLI entry point, command registry, and core commands live here.
The repo root [blacksand](../blacksand) launcher executes `cli/main.ts` directly with Node 26+
(native TypeScript type stripping, zero build step).

## Commands

| Command | Summary |
|---|---|
| `blacksand status` | Show what this machine runs and what discovery sees on it |
| `blacksand plan` | Propose steps that bring this machine to its config (applies nothing) |
| `blacksand verify` | Verify signed first-parent history and working tree |
| `blacksand t3 …` | Pass-through to `tooling/blacksand-t3/bin/t3` (`upgrade`, `update`, `check`, `drift`, `rollback`, …) |
| `blacksand merge [PR\|BRANCH]` | Land a signed PR or branch onto `main` with your hardware YubiKey (`--no-ff`, evil-merge check, push, and auto-delete remote & local branch unless `--keep-branch`), from any checkout; `--pin-file FILE` signs with no terminal |
| `blacksand push` | Push a YubiKey-signed `main` commit (and optional signed tag) via `scripts/push-main.ts` |

## Landing a pull request

`blacksand merge` lands into the repository your current directory is in (`--repo DIR` for another),
not the clone the CLI runs from. It makes the merge commit in a temporary detached worktree at the
remote's `main`, in a new private folder, and removes it afterwards, so your checkout can be on any
branch, have uncommitted changes, or have `main` checked out in another worktree. It never switches
your branch or moves your local `main` (run `git pull` where `main` is checked out).
[CONTRIBUTING](../CONTRIBUTING.md#how-a-change-reaches-main) lists the checks.

Signing asks for the YubiKey's PIN. With no terminal (an agent's tool shell in the T3 app), the T3
app's secret card delivers the PIN as a one-use file, and the agent runs:

```sh
blacksand merge <PR> --pin-file <file>
```

The file must be a regular file you own, mode 600 or stricter, at most 256 bytes. It's deleted however
the command ends, and `ssh-keygen` reads it through `scripts/askpass-pin.sh`, which answers only the PIN
prompt and unlinks the file as it reads it, never through a command line. Touch
the YubiKey when the command says so. Without `--pin-file` and without a terminal, `blacksand merge`
stops before doing anything.

## Shell shims (`blacksand` / `bs`)

Point `~/.local/bin/blacksand` and `~/.local/bin/bs` at the **runtime clone**: the clone you ran
`tooling/blacksand-t3/install.sh` from, which builds the app and which every `blacksand t3 update`
fast-forwards to `main` only after checking its signatures
([self-update](../tooling/blacksand-t3/docs/updates/self-update.md)). `~/.blacksand/t3/bin/t3` runs
the CLI in that clone, so `cat ~/.blacksand/t3/bin/t3` shows its path. Then you can run `bs merge 42`,
`bs push` or `bs t3 upgrade` from any directory:

```sh
RUNTIME_CLONE=/path/to/the/runtime/clone   # the path ~/.blacksand/t3/bin/t3 runs, without /tooling/blacksand-t3/bin/t3
ln -sf "$RUNTIME_CLONE/blacksand" ~/.local/bin/blacksand
ln -sf "$RUNTIME_CLONE/blacksand" ~/.local/bin/bs
```

Don't link them to a checkout you develop in: nothing updates it, so the command on your `PATH`
would run whatever that checkout last held, including stale or unreviewed code. To try your own
changes, run `./blacksand` from your checkout. Since `blacksand merge` lands the repository you're
in, the runtime clone's CLI lands a PR from a development worktree just as well.
