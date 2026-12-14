// The shared v6 contract fixture (addendum v2 §6 "Both repos pin identical fixture bytes"), loaded as is, and the per-case
// lookup every contract test uses. A test names the case it proves with `contractCase("<id>")`; `contract.test.ts` checks
// that every case is claimed by some test file, or by `ELSEWHERE` with the reason it is proved in the other repository.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const FIXTURE_FILE = fileURLToPath(new URL("./contract/v6-contract-fixture-v2.json", import.meta.url));
/** The fixture bytes both repositories pin. A change to the fixture is a change to this digest, in both. */
export const FIXTURE_SHA256 = "ad1adfad86044b8c6f775bdb61b9ee8deb2406c298b79b42294339dc482f1893";

export interface ContractCase {
  id: string;
  mode: "scratch" | "production" | "cluster";
  on: string;
  op: string;
  target?: string;
  issuer?: string;
  subject?: string;
  carrier?: string;
  given?: string;
  status?: number;
  code?: string;
  exit?: number;
  effect?: string;
  body?: unknown;
  challenge?: string;
  stdout?: string;
  stderr?: string;
}

const bytes = fs.readFileSync(FIXTURE_FILE);
if (createHash("sha256").update(bytes).digest("hex") !== FIXTURE_SHA256) throw new Error("the contract fixture is not the pinned bytes");
export const FIXTURE = JSON.parse(bytes.toString("utf8")) as Record<string, any> & { cases: ContractCase[] };

/** The fixture's case `id`. Throws for an unknown id, so a renamed case breaks the test that claims it. */
export function contractCase(id: string): ContractCase {
  const found = FIXTURE.cases.find((c) => c.id === id);
  if (!found) throw new Error(`no contract case ${id}`);
  return found;
}

/** Cases this repository does not implement, with where they are proved. */
export const ELSEWHERE: Record<string, string> = {
  adapter: "dotfiles ships the apps-out CONNECT adapter under agents-apps (addendum §1 TCP-only apps); its 407 before any Unix dial is tested there",
};
