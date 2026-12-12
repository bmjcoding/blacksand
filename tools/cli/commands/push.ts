// blacksand push: push a YubiKey-signed main commit (and optional signed tag)
// through scripts/push-main.ts with local repository and deploy-key defaults.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isSea } from "node:sea";
import { parseArgs } from "node:util";

import { destination, pushMain } from "../../../scripts/push-main.ts";
import { usageError, type Command } from "../../../src/core/command.ts";
import { EXIT } from "../../../src/core/envelope.ts";
import {
  defaultGenesisRoot,
  defaultPushKey,
  defaultPushUrl,
  expandHome,
  findRepoRoot,
  withPushKeyEnv,
} from "./git-defaults.ts";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function lookupGithubRepoId(ownerRepo: string): number | null {
  const result = spawnSync("gh", ["api", `repos/${ownerRepo}`, "--jq", ".id"], { encoding: "utf8", timeout: 15_000 });
  if (result.status !== 0) return null;
  const raw = result.stdout.trim();
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

const USAGE =
  "blacksand push [--tag NAME [--tag-object SHA]] [--check-github [--github OWNER/NAME] [--github-id N]] [--push-key FILE] [--url URL] [--root SHA] [--repo DIR] [--no-pin-check]";

export const push: Command = {
  name: "push",
  summary: "verify and push local main (and optional signed tag) via the deploy key",
  usage: USAGE,
  async run(args, ctx) {
    if (isSea()) {
      ctx.io.err("blacksand: blacksand push runs from a clone of the repository, not from this single binary\n");
      return EXIT.refused;
    }

    let values;
    try {
      ({ values } = parseArgs({
        args: [...args],
        options: {
          tag: { type: "string" },
          "tag-object": { type: "string" },
          "check-github": { type: "boolean", default: false },
          github: { type: "string" },
          "github-id": { type: "string" },
          "push-key": { type: "string" },
          url: { type: "string" },
          root: { type: "string" },
          repo: { type: "string" },
          "no-pin-check": { type: "boolean", default: false },
        },
      }));
    } catch (error) {
      return usageError(ctx, `${error instanceof Error ? error.message : String(error)}\nusage: ${USAGE}`);
    }

    if (values.tag !== undefined && !TAG.test(values.tag)) return usageError(ctx, 'a tag name is letters, digits, ".", "_" and "-"');
    if (values["tag-object"] !== undefined && !SHA.test(values["tag-object"])) return usageError(ctx, "--tag-object takes a full object id");
    if (values.root !== undefined && !SHA.test(values.root)) return usageError(ctx, "--root takes a full commit SHA");
    if (values["github-id"] !== undefined && !/^\d+$/.test(values["github-id"])) return usageError(ctx, "--github-id takes a numeric repository id");

    const repo = values.repo ? path.resolve(expandHome(values.repo)) : findRepoRoot();
    const url = values.url ?? defaultPushUrl(repo);
    if (!url) return usageError(ctx, "couldn't determine push URL from origin; pass --url git@github.com:OWNER/REPO.git");
    const root = values.root ?? defaultGenesisRoot(repo);
    const pushKey = values["push-key"] ? expandHome(values["push-key"]) : defaultPushKey();

    let github: { repo: string; id: number; pushKey: string | null } | null = null;
    if (values["check-github"] || values.github !== undefined) {
      let ownerRepo = values.github ?? null;
      if (!ownerRepo) {
        try {
          ownerRepo = destination(url);
        } catch (error) {
          return usageError(ctx, error instanceof Error ? error.message : String(error));
        }
      }
      if (!ownerRepo || !/^[\w.-]+\/[\w.-]+$/.test(ownerRepo)) {
        return usageError(ctx, "--check-github needs --github OWNER/NAME when --url isn't a GitHub URL");
      }
      const id = values["github-id"] !== undefined ? Number(values["github-id"]) : lookupGithubRepoId(ownerRepo);
      if (id === null) {
        return usageError(ctx, `couldn't read GitHub repository id for ${ownerRepo} via gh; pass --github-id N`);
      }
      const pushKeyText = pushKey && fs.existsSync(pushKey) ? fs.readFileSync(pushKey, "utf8") : null;
      github = { repo: ownerRepo, id, pushKey: pushKeyText };
    }

    const log: string[] = [];
    const report = (line: string) => {
      log.push(line);
      if (!ctx.json) ctx.io.out(`${line}\n`);
    };

    const result = await withPushKeyEnv(pushKey, () =>
      pushMain({
        repo,
        url,
        root,
        tag: values.tag ?? null,
        tagObject: values["tag-object"] ?? null,
        github,
        ...(values["no-pin-check"] ? { pinCheck: null } : {}),
        report,
      }),
    );

    if (ctx.json) {
      ctx.io.out(`${JSON.stringify({ ok: result.pushed && !result.problem, ...result, log }, null, 2)}\n`);
      return result.pushed && !result.problem ? EXIT.ok : EXIT.drift;
    }

    if (result.problem) {
      ctx.io.err(`${result.pushed ? "" : "not pushed: "}${result.problem}\n`);
      return EXIT.drift;
    }
    ctx.io.out(
      `pushed ${result.commit}${result.tagObject ? ` and tag ${values.tag} (${result.tagObject})` : ""} to ${url}; main read back exactly\n`,
    );
    return EXIT.ok;
  },
};
