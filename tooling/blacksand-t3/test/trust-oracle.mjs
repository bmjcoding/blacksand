// Run the frozen reference verifier with the public fixture names. Its
// relative dependency imports resolve to the component’s lib/.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const bytes = readFileSync(new URL("../../../scripts/oracles/selfupdate.mjs", import.meta.url));
assert.equal(createHash("sha256").update(bytes).digest("hex"), "afb2c6fd1bb9e3f8bb1b09f669c985c095ded6eb9484962800cc4cbfa894ee7b", "the legacy oracle must stay frozen");
const lib = new URL("../lib/", import.meta.url).href;
const source = bytes.toString("utf8").replaceAll('from "./', `from "${lib}`).replaceAll('import("./', `import("${lib}`);
export const oracle = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
