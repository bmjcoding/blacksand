// Public OSV npm export. No package names leave the machine. Only replace the
// local snapshot after the archive and every changed record have been checked.
import { severityOf } from "../../everblack/policy.mjs";
import { createHash } from "node:crypto";
import { crc32, gzipSync, inflateRawSync } from "node:zlib";
import { readPrivateJson, writeJsonAtomic } from "./atomic-file.mjs";
import { pool } from "./gates.mjs";
import { HttpError, request } from "./http.mjs";
import { decodeIndex, fresh } from "./protection.mjs";

const ROOT = "https://osv-vulnerabilities.storage.googleapis.com/npm/";
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const checksum = (record) => createHash("sha256").update(JSON.stringify(record)).digest("hex");

// Retry individual chunks of the large bootstrap download. If the export
// changes mid-download, If-Match prevents mixing two archive generations.
async function archive(read, progress) {
  const chunk = 8 << 20;
  let zip, tag, failure, done = 0;
  async function part(start) {
    const end = Math.min(start + chunk, zip?.length ?? chunk) - 1;
    const { body, headers, status } = await read("all.zip", {
      as: "bytes", withHeaders: true, maxBytes: chunk,
      headers: { Range: "bytes=" + start + "-" + end, "Cache-Control": "no-cache", ...(tag && { "If-Match": tag }) },
    });
    const range = headers.get("content-range");
    const size = Number(range?.split("/")[1]);
    if (status !== 206 || !Number.isSafeInteger(size) || size <= 0 || size > 384 << 20 ||
        range !== "bytes " + start + "-" + Math.min(size - 1, end) + "/" + size ||
        body.length !== Math.min(chunk, size - start) || !headers.get("etag") ||
        (zip && (size !== zip.length || tag !== headers.get("etag")))) throw new Error("Inconsistent OSV archive download");
    if (failure) return;
    tag = headers.get("etag");
    zip ??= Buffer.alloc(size);
    body.copy(zip, start);
    done += body.length;
    progress({ completed: Math.ceil(done / chunk), total: Math.ceil(size / chunk) });
  }
  await part(0);
  // Drain in-flight reads before starting another generation. A concurrent
  // validation failure must never be masked by an If-Match conflict.
  const starts = Array.from({ length: Math.ceil(zip.length / chunk) - 1 }, (_, i) => (i + 1) * chunk);
  await pool(starts, 6, async (start) => {
    if (failure) return;
    try { await part(start); }
    catch (error) { if (!failure || failure.status === 412) failure = error; }
  });
  if (failure instanceof HttpError && failure.status === 412) return null;
  if (failure) throw failure;
  return zip;
}

// Only read flat JSON members. Never extract archive paths. The directory
// offset fits in 32 bits even when the entry count requires ZIP64.
export function* records(zip) {
  const end = zip.length - 22;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new Error("Invalid OSV archive");
  const start = zip.readUInt32LE(end + 16);
  const stop = start + zip.readUInt32LE(end + 12);
  if (stop > end) throw new Error("Incomplete OSV archive");
  let total = 0;
  for (let i = start; i < stop;) {
    if (i + 46 > stop || zip.readUInt32LE(i) !== 0x02014b50) throw new Error("Invalid OSV directory");
    const offset = zip.readUInt32LE(i + 42);
    if (offset + 30 > start || zip.readUInt32LE(offset) !== 0x04034b50) throw new Error("Invalid OSV member");
    const size = zip.readUInt32LE(i + 24), method = zip.readUInt16LE(i + 10);
    const at = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const last = at + zip.readUInt32LE(i + 20);
    if (![0, 8].includes(method) || last > start || size > 8 << 20 || (total += size) > 2 * 1024 ** 3) {
      throw new Error("Unexpected OSV archive member");
    }
    const data = zip.subarray(at, last);
    const raw = method === 0 ? data : inflateRawSync(data, { maxOutputLength: size });
    if (raw.length !== size || crc32(raw) !== zip.readUInt32LE(i + 16)) throw new Error("Damaged OSV record");
    yield JSON.parse(raw);
    i += 46 + zip.readUInt16LE(i + 28) + zip.readUInt16LE(i + 30) + zip.readUInt16LE(i + 32);
    if (i > stop) throw new Error("Truncated OSV directory");
  }
}

export function indexRecords(entries, index = new Map(), missing = new Map()) {
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || !ID.test(entry.id)) throw new Error("Invalid advisory ID");
    if (missing.has(entry.id) && Date.parse(entry.modified) >= missing.get(entry.id)) missing.delete(entry.id);
    if (entry.withdrawn) continue;
    for (const item of entry.affected ?? []) {
      if (item.package?.ecosystem !== "npm") continue;
      const name = item.package.name;
      if (typeof name !== "string" || !name) throw new Error("Missing npm advisory package");
      const level = item.ecosystem_specific?.severity ?? entry.database_specific?.severity;
      const severity = severityOf(entry.id, level, entry.database_specific?.cwe_ids ?? []);
      const ranges = (item.ranges ?? []).filter(r => r.type !== "GIT").map(r => r.events);
      const all = ranges.some(events => events?.length === 1 && events[0]?.introduced === "0");
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(all ? [entry.id, severity] : [entry.id, severity, item.versions ?? [], ranges]);
    }
  }
  return index;
}

function cached(file) {
  const value = readPrivateJson(file, 32 << 20);
  if (!value?.data?.recent || value.checksum !== checksum(value.data)) return null;
  return value.data;
}

function unpack(data) {
  const bytes = Buffer.from(data.payload, "base64");
  return { checkedAt: data.checkedAt, bytes, index: decodeIndex(bytes) };
}

export function loadFeed(file, now = Date.now()) {
  const data = cached(file);
  if (!data || !fresh(data.checkedAt, now)) throw new Error("Advisory data unavailable or stale. Check for updates online.");
  return unpack(data);
}

async function recentChanges(read, now, previous) {
  // Keep overlapping checkpoints. One advisory can be amended or withdrawn
  // without losing our place, including changes sharing a timestamp.
  const csv = await read("modified_id.csv", { as: "text", headers: { Range: "bytes=0-65535", "Cache-Control": "no-cache" }, maxBytes: 16 << 20 });
  const recent = csv.trim().split(/\r?\n/, 128).map(line => {
    const [date, id] = line.split(",");
    if (!id || !ID.test(id) || !Number.isFinite(Date.parse(date))) throw new Error("Invalid OSV change list");
    return [id, Date.parse(date)];
  });
  if (recent[0][1] < previous || recent[0][1] > now + 600_000 || now - recent[0][1] > 7 * 86400_000) {
    throw new Error("Stale or inconsistent OSV change list");
  }
  return recent;
}

export async function refreshFeed(file, { get = request, now = Date.now(), force = false, progress = () => {}, minNames = 100_000 } = {}) {
  const old = cached(file);
  if (!force && old && fresh(old.checkedAt, now) && now - old.checkedAt < 5 * 60_000) return unpack(old);
  const deadline = Date.now() + 180_000;
  const read = (key, options) => get(ROOT + key, { redirect: "error", attempts: 2, deadlineMs: deadline - Date.now(), ...options });
  let recent = await recentChanges(read, now, old?.recent[0][1] ?? 0);
  let index, bytes, loadedAt = old?.loadedAt;
  const previous = new Map(old?.recent);
  let changed = new Map(recent.filter(([id, time]) => previous.get(id) !== time));
  if (changed.size === recent.length || !Number.isSafeInteger(loadedAt) || loadedAt > now || now - loadedAt >= 7 * 86400_000) {
    let zip = await archive(read, progress);
    if (!zip) {
      recent = await recentChanges(read, now, recent[0][1]);
      zip = await archive(read, progress);
      if (!zip) throw new Error("OSV archive changed twice during download");
    }
    changed = new Map(recent);
    index = indexRecords(records(zip), new Map(), changed);
    if (index.size < minNames || changed.size === recent.length) throw new Error("Incomplete npm advisory export");
    loadedAt = now;
  } else {
    ({ index, bytes } = unpack(old));
  }
  if (changed.size) {
    const updates = await pool([...changed], 8, async ([id, modified]) => {
      const item = await read(id + ".json", { maxBytes: 8 << 20 });
      if (item.id !== id || !(Date.parse(item.modified) >= modified)) throw new Error("Inconsistent OSV advisory update");
      return item;
    });
    for (const [name, entries] of index) {
      if (!entries.some(([id]) => changed.has(id))) continue;
      const kept = entries.filter(([id]) => !changed.has(id));
      if (kept.length) index.set(name, kept);
      else index.delete(name);
    }
    indexRecords(updates, index);
    bytes = null;
  }
  bytes ??= gzipSync(JSON.stringify([...index]), { level: 1 });
  if (bytes.length > 23 << 20) throw new Error("OSV cache exceeds size limit");
  const data = { recent, loadedAt, checkedAt: now, payload: bytes.toString("base64") };
  writeJsonAtomic(file, { data, checksum: checksum(data) });
  return { checkedAt: now, bytes, index };
}
