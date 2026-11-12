// The signer's check of a proposed pin against main's, by the repository's own rules: src/trust/'s evaluatorShape,
// the bounds every Mac applies to an evaluator commit (validatePin on both pins, so every field, date, tool and lock
// hash; no channel added, dropped or moved back; no reviewed tool or lock removed or replaced; an approval only with a
// move). It reads the two files as data. It runs from the signer's own program (a verified commit's ci/ and
// src/trust/, ci/cloud/boot.sh), never from the checkout it signs onto.
//
//   node ci/signer/check-pin.ts MAIN-PIN PROPOSED-PIN PIN-PATH
//     exit 0 when the proposed pin is within the bounds; else 1, saying why on stderr.

import * as fs from "node:fs";

import { REGULAR } from "../../src/trust/git.ts";
import { evaluatorShape } from "../../src/trust/evaluator.ts";

const [main, proposed, pinFile] = process.argv.slice(2);
if (!main || !proposed || !pinFile) {
  console.error("usage: check-pin.ts MAIN-PIN PROPOSED-PIN PIN-PATH");
  process.exit(2);
}
const why = evaluatorShape({
  parents: 1,
  files: [pinFile],
  pinFile,
  before: fs.readFileSync(main, "utf8"),
  after: fs.readFileSync(proposed, "utf8"),
  beforeMode: REGULAR,
  afterMode: REGULAR,
});
if (why) {
  console.error(why);
  process.exit(1);
}
