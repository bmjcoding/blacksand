// Which kind of signature a commit carries. Only SSH signatures are checked, and
// only against the parent's allowed-signers list; who a signature is from is
// what ssh-keygen finds in that list (history.ts), with no second reading of the
// list here (listedKeys reads it only to show people the keys it names). Git would check OpenPGP and X.509 signatures against whatever
// keyring and program the machine has, which nobody here chose, so those never
// reach git.

import { createHash } from "node:crypto";

export const SIGNERS = ".allowed_signers";

export type SignatureKind = "ssh" | "openpgp" | "x509" | "unknown";

// A Map, not an object literal: a header naming "constructor" must not find Object's.
const ARMOR = new Map<string, SignatureKind>([
  ["-----BEGIN SSH SIGNATURE-----", "ssh"],
  ["-----BEGIN PGP SIGNATURE-----", "openpgp"],
  ["-----BEGIN SIGNED MESSAGE-----", "x509"],
]);

const HEADERS = ["gpgsig ", "gpgsig-sha256 "];

/**
 * The signature on a raw commit object: its kind, "unknown" (several, or another
 * kind), or null when unsigned. Read as git reads a commit: header lines split
 * on LF alone, up to the first empty line, each header named by the literal
 * text that starts its line. CR, U+2028 and U+2029 are bytes inside a line.
 */
export function signatureKind(raw: string): SignatureKind | null {
  const end = raw.indexOf("\n\n");
  const armors: string[] = [];
  for (const line of (end === -1 ? raw : raw.slice(0, end)).split("\n")) {
    const name = HEADERS.find((header) => line.startsWith(header));
    if (name) armors.push(line.slice(name.length));
  }
  const [only, ...more] = armors;
  if (only === undefined) return null;
  if (more.length) return "unknown";
  return ARMOR.get(only) ?? "unknown";
}

/** One key an allowed-signers list names: who it's for, its type, and its SHA-256 fingerprint as ssh-keygen -l prints it (null when the key can't be read). */
export interface ListedKey {
  principals: string;
  type: string;
  fingerprint: string | null;
}

/** A key type ssh-keygen takes in an allowed-signers list (plain, security-key and certificate forms). */
const KEY_TYPE = /^(?:ssh-|ecdsa-sha2-|sk-ssh-|sk-ecdsa-sha2-)[\w.@-]+$/;

/**
 * The SHA-256 fingerprint of a public key (`SHA256:` and unpadded base64, as
 * `ssh-keygen -l` prints it), or null unless `base64` is a key of `type` in SSH
 * wire form (a placeholder, or a key of another type, has none).
 */
export function fingerprint(type: string, base64: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const blob = Buffer.from(base64, "base64");
  if (blob.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "") || blob.length < 4) return null;
  const length = blob.readUInt32BE(0);
  if (blob.subarray(4, 4 + length).toString("latin1") !== type) return null;
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * The keys an allowed-signers list names, in order, for people to compare with
 * a published list. Display only: who may sign is what ssh-keygen finds in the
 * list (history.ts), never this reading of it.
 */
export function listedKeys(text: string): ListedKey[] {
  const keys: ListedKey[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Whitespace separates fields, except inside double quotes (a quoted principal, namespaces="git,file").
    const fields = trimmed.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
    const at = fields.findIndex((field, i) => i > 0 && KEY_TYPE.test(field));
    const principals = (fields[0] ?? "").replace(/^"(.*)"$/, "$1");
    if (at === -1) keys.push({ principals, type: "", fingerprint: null });
    else keys.push({ principals, type: fields[at]!, fingerprint: fingerprint(fields[at]!, fields[at + 1] ?? "") });
  }
  return keys;
}
