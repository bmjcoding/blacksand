// The test runner's removal of its temporary root (scripts/test.ts removeTree). A test can leave a macOS "deny delete" ACL
// in the root, which the runner clears before removing it. Breaks if that clearing follows a link out of the root (chmod -RN
// does: -R can't take -h), or the root survives.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { removeTree } from "./test.ts";

const acl = (file: string): string => execFileSync("/bin/ls", ["-lde", file], { encoding: "utf8" });
const addAcl = (entry: string, file: string): void => void execFileSync("/bin/chmod", ["+a", entry, file]);

test("removeTree clears ACLs inside the root, never through a link, and removes the root", { skip: process.platform !== "darwin" && "macOS ACLs" }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remove-tree-")));
  const outside = path.join(base, "outside");
  const outsideFile = path.join(outside, "file");
  try {
    fs.mkdirSync(outside);
    fs.writeFileSync(outsideFile, "x");
    addAcl("everyone deny delete", outside);
    addAcl("everyone deny delete", outsideFile);
    const root = path.join(base, "root");
    // Links to both, kept by a folder whose entries can't be deleted until its ACL goes: the clearing meets them.
    const holder = path.join(root, "holder");
    fs.mkdirSync(holder, { recursive: true });
    fs.symlinkSync(outside, path.join(holder, "to-dir"));
    fs.symlinkSync(outsideFile, path.join(holder, "to-file"));
    addAcl("everyone deny delete_child", holder);
    // A folder as listen.test.ts's ACL case leaves one.
    const stuck = path.join(root, "stuck");
    fs.mkdirSync(stuck);
    addAcl("everyone deny delete", stuck);
    assert.throws(() => fs.rmSync(root, { recursive: true, force: true }), "a plain removal fails here");

    removeTree(root);
    assert.equal(fs.existsSync(root), false, "the root is gone");
    assert.match(acl(outside), /deny delete/, "the linked folder keeps its ACL");
    assert.match(acl(outsideFile), /deny delete/, "the linked file keeps its ACL");
  } finally {
    execFileSync("/bin/chmod", ["-N", outsideFile, outside]);
    fs.rmSync(base, { recursive: true, force: true });
  }
});
