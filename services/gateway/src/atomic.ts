// Atomic file replacement (S §8.1) and the file-system seam the storage modules share.
//
// `writeAtomic` makes `file` hold exactly `data` or leaves it as it was: the bytes go to an exclusive temp file beside it
// (`<file>.<random>.tmp`, created with `wx`, its mode set exactly whatever the umask), every byte is written (a short write continues, a zero-byte write is a failure),
// the temp file is synced and closed, renamed over `file`, and the directory is synced so the rename itself is durable.
//
// Two kinds of failure, told apart by `AtomicError.uncertain`:
// - before the rename: the temp file is removed and `file` is untouched (`uncertain: false`); the caller may report failure;
// - at or after the rename (the rename call or the directory sync): the new bytes may or may not survive a crash
//   (`uncertain: true`). The caller must block service until the owner recovers (S §8.1 last paragraph).
//
// `FsOps` is the narrow set of synchronous calls storage uses, so tests can inject failures at each step. `realFs` is node:fs.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface FsStat {
  isFile(): boolean;
  isDirectory(): boolean;
  mode: number;
  size: number;
}

export interface FsOps {
  open(file: string, flags: "r" | "wx", mode?: number): number;
  /** Writes at the descriptor's position; returns the bytes taken, which may be fewer than `length`. */
  write(fd: number, data: Uint8Array, offset: number, length: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
  /** Sets the open file's mode exactly (the umask applies only at creation). */
  fchmod(fd: number, mode: number): void;
  rename(from: string, to: string): void;
  unlink(file: string): void;
  mkdir(dir: string, mode: number): void;
  chmod(file: string, mode: number): void;
  readFile(file: string): Buffer;
  readdir(dir: string): string[];
  /** null when nothing is at `file`. */
  stat(file: string): FsStat | null;
  statfs(dir: string): { bavail: number; bsize: number };
  /** Optional: at most `length` bytes of `file` from `offset` (fewer at its end), reading nothing before or after (page scans). */
  readAt?(file: string, offset: number, length: number): Buffer;
}

export const realFs: FsOps = {
  open: (file, flags, mode) => fs.openSync(file, flags, mode),
  write: (fd, data, offset, length) => fs.writeSync(fd, data, offset, length),
  fsync: (fd) => fs.fsyncSync(fd),
  close: (fd) => fs.closeSync(fd),
  fchmod: (fd, mode) => fs.fchmodSync(fd, mode),
  rename: (from, to) => fs.renameSync(from, to),
  unlink: (file) => fs.unlinkSync(file),
  mkdir: (dir, mode) => void fs.mkdirSync(dir, { mode }),
  chmod: (file, mode) => fs.chmodSync(file, mode),
  readFile: (file) => fs.readFileSync(file),
  readdir: (dir) => fs.readdirSync(dir),
  stat: (file) => fs.statSync(file, { throwIfNoEntry: false }) ?? null,
  statfs: (dir) => fs.statfsSync(dir),
  readAt: (file, offset, length) => {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = fs.readSync(fd, buf, read, length - read, offset + read);
        if (n === 0) break;
        read += n;
      }
      return buf.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  },

};

export class AtomicError extends Error {
  /** True when the failure came at or after the rename: the file may hold either version. */
  readonly uncertain: boolean;
  constructor(uncertain: boolean, message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = "AtomicError";
    this.uncertain = uncertain;
  }
}

/** Writes all of `data` at the descriptor's position. A zero-byte write throws: the loop would otherwise spin. */
export function writeFully(fsOps: FsOps, fd: number, data: Uint8Array): void {
  for (let written = 0; written < data.byteLength; ) {
    const n = fsOps.write(fd, data, written, data.byteLength - written);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`write took ${n} bytes of ${data.byteLength - written}`);
    written += n;
  }
}

/** Syncs a directory so the names created, renamed or removed in it survive a crash. */
export function syncDir(dir: string, fsOps: FsOps = realFs): void {
  const fd = fsOps.open(dir, "r");
  try {
    fsOps.fsync(fd);
  } finally {
    fsOps.close(fd);
  }
}

export function writeAtomic(file: string, data: Buffer | string, opts: { fs?: FsOps; mode?: number } = {}): void {
  const fsOps = opts.fs ?? realFs;
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    const mode = opts.mode ?? 0o600;
    fd = fsOps.open(tmp, "wx", mode);
    // The process umask masks the mode `open` creates with (0640 under 0077 is 0600): set it exactly before anything is renamed.
    fsOps.fchmod(fd, mode);
    writeFully(fsOps, fd, bytes);
    fsOps.fsync(fd);
    const open = fd;
    fd = null;
    fsOps.close(open);
  } catch (error) {
    if (fd !== null) quietly(() => fsOps.close(fd as number));
    quietly(() => fsOps.unlink(tmp));
    throw new AtomicError(false, `could not write ${file}: ${message(error)}`, { cause: error });
  }
  try {
    fsOps.rename(tmp, file);
  } catch (error) {
    // The rename may have happened; if it did not, the temp file is ours to remove.
    quietly(() => fsOps.unlink(tmp));
    throw new AtomicError(true, `could not rename the new ${file} into place: ${message(error)}`, { cause: error });
  }
  try {
    syncDir(path.dirname(file), fsOps);
  } catch (error) {
    throw new AtomicError(true, `could not sync the directory of ${file}: ${message(error)}`, { cause: error });
  }
}

function quietly(step: () => void): void {
  try {
    step();
  } catch {
    // Cleanup after a failure already being reported.
  }
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
