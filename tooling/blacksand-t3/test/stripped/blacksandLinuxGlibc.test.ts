// Copied to scripts/ in a stripped upstream checkout and run there (rules build/linux-glibc-*):
// a folder built here is scanned against this machine's glibc, a .deb or a portable package
// against upstream's release ceiling (2.39), and every ELF file must be readable either way.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import * as AfterPack from "./linux-after-pack.ts";

const afterPack = AfterPack.default;
const scans = process.platform === "linux";

/** A minimal x86-64 ELF file that needs GLIBC_<version> (upstream's own test fixture, as a function). */
function elfFixture(version: string): Buffer {
  const strings = Buffer.from(`\0libc.so.6\0GLIBC_${version}\0`);
  const names = Buffer.from("\0.shstrtab\0.dynstr\0.gnu.version_r\0");
  const stringsOffset = 64;
  const namesOffset = stringsOffset + strings.length;
  const needsOffset = namesOffset + names.length;
  const sectionsOffset = needsOffset + 32;
  const elf = Buffer.alloc(sectionsOffset + 4 * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  elf.writeUInt32LE(1, 20);
  elf.writeBigUInt64LE(BigInt(sectionsOffset), 40);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(64, 58);
  elf.writeUInt16LE(4, 60);
  elf.writeUInt16LE(1, 62);
  strings.copy(elf, stringsOffset);
  names.copy(elf, namesOffset);
  elf.writeUInt16LE(1, needsOffset);
  elf.writeUInt16LE(1, needsOffset + 2);
  elf.writeUInt32LE(1, needsOffset + 4);
  elf.writeUInt32LE(16, needsOffset + 8);
  elf.writeUInt16LE(2, needsOffset + 16 + 6);
  elf.writeUInt32LE(11, needsOffset + 16 + 8);
  for (const [index, name, type, offset, size, link] of [
    [1, 1, 3, namesOffset, names.length, 0],
    [2, 11, 3, stringsOffset, strings.length, 0],
    [3, 19, 0x6ffffffe, needsOffset, 32, 2],
  ] as const) {
    const section = sectionsOffset + index * 64;
    elf.writeUInt32LE(name, section);
    elf.writeUInt32LE(type, section + 4);
    elf.writeBigUInt64LE(BigInt(offset), section + 24);
    elf.writeBigUInt64LE(BigInt(size), section + 32);
    elf.writeUInt32LE(link, section + 40);
    elf.writeBigUInt64LE(1n, section + 48);
  }
  elf.writeUInt32LE(1, sectionsOffset + 3 * 64 + 44);
  return elf;
}

/**
 * Runs the packaging hook on an app folder holding `files` (name to contents) for `target`. A
 * folder-only build (blacksand's `--target dir`) reaches the hook with no targets at all:
 * electron-builder's Linux packager makes none for `dir`.
 */
async function pack(target: string | null, files: Record<string, Buffer>) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3b-glibc-"));
  const deb = { name: target ?? "dir", options: { depends: ["libc6 (>= 2.17)", "libgtk-3-0"] } };
  try {
    for (const [name, contents] of Object.entries(files)) await NodeFSP.writeFile(NodePath.join(root, name), contents);
    await afterPack({ appOutDir: root, electronPlatformName: "linux", targets: target === null ? [] : [deb] } as never);
    return deb.options.depends;
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

describe.skipIf(!scans)("blacksand: Linux glibc scan", () => {
  it("a folder built here takes what this machine's glibc has", async () => {
    const host = AfterPack.blacksandHostGlibc();
    expect(host).toMatch(/^\d+\.\d+$/);
    for (const target of [null, "dir"]) {
      await expect(pack(target, { main: elfFixture("2.34"), helper: elfFixture(host) })).resolves.toBeDefined();
    }
  });

  it("refuses a helper that needs a newer glibc than this machine has, and an unreadable ELF file", async () => {
    for (const target of [null, "dir"]) {
      await expect(pack(target, { main: elfFixture("2.34"), helper: elfFixture("2.99") })).rejects.toThrow(`helper: requires GLIBC_2.99, exceeding build ceiling ${AfterPack.blacksandHostGlibc()}`);
      const malformed = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60, 0xff)]);
      await expect(pack(target, { main: elfFixture("2.34"), broken: malformed })).rejects.toThrow(/Cannot validate glibc compatibility of .*broken/);
    }
  });

  it("keeps upstream's 2.39 release ceiling, and its libc6 dependency, for a .deb and a portable package", async () => {
    await expect(pack("deb", { main: elfFixture("2.34"), helper: elfFixture("2.99") })).rejects.toThrow(/requires GLIBC_2\.99, exceeding build ceiling 2\.39/);
    await expect(pack("AppImage", { main: elfFixture("2.34"), helper: elfFixture("2.99") })).rejects.toThrow(/exceeding build ceiling 2\.39/);
    expect(await pack("deb", { main: elfFixture("2.34") })).toEqual(["libgtk-3-0", "libc6 (>= 2.34)"]);
  });
});
