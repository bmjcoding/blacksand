// blacksand updates …: what the update pipeline holds, worked out on this machine, and the exact approval entry for the
// owner to sign (ci/pipeline/updates.mjs, with every argument after `updates` passed through). It runs from a clone,
// so a single binary refuses it. It signs and commits nothing.

import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

import type { Command } from "../core/command.ts";
import { EXIT } from "../core/envelope.ts";

export const UPDATES_CLI = fileURLToPath(new URL("../../ci/pipeline/updates.mjs", import.meta.url));

export const updates: Command = {
  name: "updates",
  summary: "what the update pipeline holds, and the exact approval entry to sign",
  usage: "blacksand updates [--channel C] [--approve NAME@VERSION --flag FLAG --reason TEXT]",
  passthrough: true,
  async run(args, ctx) {
    if (isSea()) {
      ctx.io.err("blacksand: blacksand updates runs from a clone of the repository (its ./blacksand), not from this single binary\n");
      return EXIT.refused;
    }
    const { status } = ctx.run(process.execPath, [UPDATES_CLI, ...args]);
    return status ?? EXIT.refused;
  },
};
