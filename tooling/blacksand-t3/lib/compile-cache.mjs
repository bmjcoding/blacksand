// Isolated compiler intermediates. The owner stores a small receipt after verification.
// All bytes and all filesystem operations on the payloads stay in the builder.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { readPrivateJson, writeJsonAtomic } from "./atomic-file.mjs";
import { verification } from "./verification.mjs";

const apps = ["web", "server", "desktop"];
const units = [...apps, "monitor"];
const hex = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

// Project untrusted events and on-disk records onto fixed names and bounded
// values. Nothing from the worker can select a file on the owner's machine.
function entries(record) {
  const result = {};
  for (const unit of units) {
    const item = record?.[unit];
    if (hex(item?.key) && hex(item.digest) && [0, 1].includes(item.slot)) {
      result[unit] = { key: item.key, digest: item.digest, slot: item.slot };
    }
  }
  return result;
}

export function compileSession({ file, sha, version, policy, compilerPolicy = policy, download = false }) {
  // The publication scope binds this exact run. Compatibility only determines
  // which previously verified receipts the builder may try against fresh inputs.
  const policyId = policy();
  const scope = digest(["check-compile/2", sha, version, policyId]);
  const compatibility = digest(["check-inputs/2", compilerPolicy()]);
  const signedMonitor = digest(["download-monitor/1", policyId]);
  const release = digest(version);
  const record = readPrivateJson(file, 4096);
  const previous = {}, slots = {};
  for (const [name, item] of Object.entries(entries(record?.units))) {
    slots[name] = item.slot;
    if (record.schema !== 2 || !hex(record.scope) || record.compatibility !== compatibility) continue;
    // Downloads require the original compilation's exact release and full policy.
    // Only the version-independent monitor from an approved update can cross releases.
    const origin = record.origins?.[name];
    if (!download || origin === scope || (name === "monitor" && origin === signedMonitor)) previous[name] = item;
  }
  return {
    request: { scope, compatibility, release, previous, slots },
    finish(report, gates) {
      const accepted = entries(report?.scope === scope ? report.units : null);
      const status = {}, origins = {};
      for (const name of units) {
        const item = accepted[name];
        const hit = item && previous[name] && digest(item) === digest(previous[name]);
        // Rechecking a hit under different rules must not relabel its original inputs.
        const origin = hit ? record.origins?.[name] : scope;
        if (item && hex(origin)) origins[name] = download && name === "monitor" ? signedMonitor : origin;
        status[name] = !item ? "disabled" : hit ? "hit" : "rebuilt";
      }
      if (Object.keys(accepted).length && Object.values(verification(gates)).every((gate) => gate === "passed")) {
        try {
          if (policy() !== policyId) return { ...status, recorded: false };
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          writeJsonAtomic(file, { schema: 2, scope, compatibility, origins, units: accepted });
        } catch { return { ...status, recorded: false }; }
        return { ...status, recorded: true };
      }
      return { ...status, recorded: false };
    },
  };
}

// Hash relative paths, types, modes, lengths and contents. Never follow a link
// when copying compiler outputs. Input symlinks contribute their literal target.
function treeHash(root, { copyTo, skip, inspect, onLink, cargoBinary = false } = {}) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1 << 20);
  let total = 0, count = 0;
  function visit(file, rel) {
    const stat = fs.lstatSync(file);
    const mode = stat.mode & 0o777;
    const add = (...fields) => hash.update(JSON.stringify([rel, mode, ...fields]) + "\n");
    const dest = copyTo && (rel ? path.join(copyTo, rel) : copyTo);
    if (++count > 100000) throw new Error("too many compiler entries");
    if (stat.isDirectory()) {
      add("dir");
      if (dest) fs.mkdirSync(dest, { mode: 0o700 });
      for (const name of fs.readdirSync(file).sort()) {
        // Dependencies are installed frozen from the included lockfile.
        if (!copyTo && (name === "node_modules" || name === ".git")) continue;
        const child = rel ? rel + "/" + name : name;
        if (!skip?.(child)) visit(path.join(file, name), child);
      }
      if (dest) fs.chmodSync(dest, mode);
      return;
    }
    if (!copyTo && stat.isSymbolicLink()) {
      onLink?.(rel);
      return add("link", fs.readlinkSync(file));
    }
    if (!stat.isFile()) throw new Error("unsupported compiler entry");
    if (copyTo && (stat.mode & 0o7000 || (!cargoBinary && stat.nlink !== 1))) throw new Error("unsafe compiler output");
    if ((total += stat.size) > 2 ** 31) throw new Error("compiler input or output too large");
    add("file", stat.size);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let out;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("file changed");
      if (dest) out = fs.openSync(dest, "wx", 0o600);
      let offset = 0;
      while (offset < stat.size) {
        const n = fs.readSync(fd, buffer, 0, buffer.length, offset);
        if (!n) break;
        const bytes = buffer.subarray(0, n);
        hash.update(bytes);
        inspect?.(rel, bytes, offset);
        if (dest) fs.writeFileSync(out, bytes);
        offset += n;
      }
      if (offset !== stat.size || fs.fstatSync(fd).size !== offset) throw new Error("changed during hash");
      if (dest) fs.fchmodSync(out, mode);
    } finally {
      fs.closeSync(fd);
      if (out !== undefined) fs.closeSync(out);
    }
  }
  visit(root, "");
  return hash.digest("hex");
}

function tools(env, cwd) {
  const probes = [["cargo", "-V"], ["rustc", "-vV"], ["cc", "--version"]];
  if (process.platform === "darwin") probes.push(["xcrun", "--sdk", "macosx", "--show-sdk-version"]);
  if (process.platform === "linux") probes.push(["ldd", "--version"]);
  return probes.map(([cmd, ...flags]) => {
    const result = spawnSync(cmd, flags, { env, cwd, encoding: "utf8", timeout: 5000 });
    if (result.status !== 0 || !result.stdout) throw new Error("unknown native toolchain");
    return result.stdout;
  });
}

// The frozen install checks package resolution. Include the installed graph
// and task runner as well as the workspace lock and pinned pnpm policy.
function installedGraph(work) {
  const modules = path.join(work, "node_modules");
  plainDir(modules);
  return [".bin/vp", ".pnpm/lock.yaml"].map((entry) => {
    const file = fs.realpathSync(path.join(modules, entry));
    if (!file.startsWith(modules + path.sep) || !fs.lstatSync(file).isFile()) throw new Error("unknown workspace tool");
    return treeHash(file);
  });
}

function plainDir(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("expected a real directory");
}

// Fixed destinations only. Never replace a tracked file or traverse a link.
function destination(work, relative) {
  let at = work;
  for (const part of relative.split("/").slice(0, -1)) {
    at = path.join(at, part);
    if (!fs.existsSync(at)) fs.mkdirSync(at);
    plainDir(at);
  }
  return path.join(work, relative);
}

function readInput(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > (4 << 20)) throw new Error("invalid compiler input");
  return fs.readFileSync(file, "utf8");
}

// Only src/ trees with a known owner are private. Keep manifests, configs,
// generators, lockfiles, license data and unclassified inputs shared.
function workspace(work) {
  const roots = new Map();
  const names = new Map([["~", "web"]]);
  function add(dir, id) {
    const root = path.join(work, dir);
    plainDir(root);
    const file = path.join(root, "package.json");
    const manifest = JSON.parse(readInput(file));
    if (!manifest.name || names.has(manifest.name)) throw new Error("ambiguous workspace package");
    names.set(manifest.name, id);
    const src = dir + "/src";
    if (!fs.existsSync(path.join(work, src)) && !apps.includes(id)) return;
    plainDir(path.join(work, src));
    roots.set(src, { id, manifest });
  }
  plainDir(path.join(work, "apps"));
  for (const app of apps) add("apps/" + app, app);
  const packages = path.join(work, "packages");
  if (fs.existsSync(packages)) {
    plainDir(packages);
    for (const dir of fs.readdirSync(packages, { withFileTypes: true })) {
      if (dir.isDirectory() && dir.name !== "node_modules" && fs.existsSync(path.join(packages, dir.name, "package.json"))) {
        add("packages/" + dir.name, "packages/" + dir.name);
      }
    }
  }
  return { roots, names };
}

// Declared dependencies include dynamic imports. Also follow direct sibling
// imports and workspace aliases. A shared consumer widens all three keys.
function bundleKeys(work, base) {
  const { roots, names } = workspace(work);
  const graph = new Map();
  const sharedSource = /^(?:packages\/|apps\/(?:web|desktop|server)\/|scripts\/(?:lib\/|build-desktop-artifact\.ts$)|vite\.config\.ts$)/;
  function fingerprint(prefix, owner, manifest, skip) {
    const refs = new Set();
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        // The server CLI copies web/dist after compilation. This dev edge
        // orders that task only. A real module import below still counts.
        if (owner === "server" && field === "devDependencies" && name === "@t3tools/web") continue;
        if (names.has(name)) refs.add(names.get(name));
        else if (String(spec).startsWith("workspace:")) throw new Error("unknown workspace dependency");
      }
    }
    const relevant = (rel) => owner !== "shared" || sharedSource.test(rel);
    let tail = "";
    const hash = treeHash(path.join(work, prefix), {
      skip,
      onLink(rel) {
        if (relevant(rel)) for (const { id } of roots.values()) refs.add(id);
      },
      inspect(rel, bytes, offset) {
        if (!relevant(rel) || !/\.(?:[cm]?[jt]sx?|css|scss|html)$/.test(rel)) return;
        if (/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\./.test(rel)) return;
        const source = (offset ? tail : "") + bytes.toString("latin1");
        tail = source.slice(-256);
        // Root lint globs and comments frequently mention sibling paths.
        for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s*|import\.meta\.glob\s*\(\s*)["'\x60]([^"'\x60\r\n]+)/g)) {
          const spec = match[1];
          if (spec.includes(".repos/")) throw new Error("import from reference checkout");
          if (spec.startsWith(".")) {
            const file = path.posix.join(prefix, path.posix.dirname(rel), spec);
            if (file === ".." || file.startsWith("../") || file.startsWith(".repos/")) throw new Error("import outside workspace");
            const root = roots.get(file.split("/", 3).join("/"));
            if (root) refs.add(root.id);
            continue;
          }
          const name = spec.split("/", spec.startsWith("@") ? 2 : 1).join("/");
          const sibling = /(?:^|\/)(web|desktop|server|packages\/[^/]+)\/src(?:\/|$)/.exec(spec);
          const dependency = sibling?.[1] ?? names.get(name);
          if (dependency) refs.add(dependency);
        }
      },
    });
    graph.set(owner, { hash, refs });
  }
  // .repos contains reference checkouts excluded by upstream's workspace.
  fingerprint("", "shared", {}, (rel) =>
    roots.has(rel) || rel === "native/resource-monitor" || rel === ".repos");
  for (const [rel, { id, manifest }] of roots) fingerprint(rel, id, manifest);
  const installed = installedGraph(work);
  // The web license generator reads this JSON directly, outside the imports.
  const device = path.join(work, "apps/server/src/device");
  let license = null;
  if (fs.existsSync(device)) {
    plainDir(device);
    const versions = path.join(device, "deviceToolVersions.json");
    if (fs.existsSync(versions)) license = digest(readInput(versions));
  }
  const keys = {};
  for (const app of apps) {
    // Set iteration visits newly added dependencies once, even in cycles.
    const deps = new Set([app, "shared"]);
    for (const dep of deps) for (const ref of graph.get(dep)?.refs ?? []) deps.add(ref);
    const inputs = [...deps].sort().map((id) => [id, graph.get(id)?.hash]);
    keys[app] = digest([base, app, installed, deps.has("web") ? license : null, inputs]);
  }
  return keys;
}

function monitorRecipe(work) {
  plainDir(path.join(work, "scripts"));
  const script = readInput(path.join(work, "scripts/build-desktop-artifact.ts"));
  return [
    /^export function resolveResourceMonitorRustTargets\([\s\S]*?^\}$/gm,
    /^export function resourceMonitorExecutableName\([\s\S]*?^\}$/gm,
    /^export const stageResourceMonitor = Effect\.fn\("stageResourceMonitor"\)[\s\S]*?^\}\);$/gm,
  ].map((pattern) => {
    const blocks = script.match(pattern);
    if (blocks?.length !== 1) throw new Error("unknown monitor recipe");
    return blocks[0];
  });
}

function monitorInputs(work, env) {
  // cargo runs at the repository root with an explicit locked manifest.
  plainDir(path.join(work, "native"));
  plainDir(path.join(work, "native/resource-monitor"));
  const inputs = ["native/resource-monitor"];
  for (const dir of ["", "native/"]) {
    for (const name of [".cargo", "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml"]) inputs.push(dir + name);
  }
  const files = inputs.map((rel) => {
    const file = path.join(work, rel);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [rel, null];
    return [rel, treeHash(file, { onLink() { throw new Error("unknown native input"); } })];
  });
  if (env.HOME) {
    const cargo = env.CARGO_HOME ?? path.join(env.HOME, ".cargo");
    if (fs.existsSync(cargo)) {
      plainDir(cargo);
      for (const name of ["config", "config.toml"]) {
        const file = path.join(cargo, name);
        if (fs.existsSync(file)) files.push([name, digest(readInput(file))]);
      }
    }
  }
  return [monitorRecipe(work), files];
}

export function prepareCompilation({ request, work, state, temp, env, args, nativeTools = tools, log }) {
  if (!hex(request?.scope) || !hex(request.compatibility) || !hex(request.release)) return null;
  const previous = entries(request.previous);
  const arch = args[args.indexOf("--arch") + 1];
  if (!args.includes("--arch") || !["arm64", "x64"].includes(arch)) return null;
  const target = (arch === "arm64" ? "aarch64" : "x86_64") + (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-gnu");
  const native = "native/resource-monitor";
  const paths = {
    web: "apps/web/dist",
    server: "apps/server/dist",
    desktop: "apps/desktop/dist-electron",
    monitor: native + "/target/" + target + "/release/t3-resource-monitor",
  };
  const { TERM, BLACKSAND_T3_MAC_ICON, ...compilerEnv } = env;
  const base = [request.compatibility, process.platform, os.release(), process.arch, compilerEnv, args];
  const keys = {}, saved = {}, hits = {};
  const cache = path.join(state, "compile-v2");
  const slotPath = (name, slot) => path.join(cache, name + "-" + slot);
  try {
    plainDir(state);
    plainDir(work);
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    plainDir(cache);
  } catch {
    log("compiler cache unavailable, compiling from source");
    return null;
  }
  try {
    Object.assign(keys, bundleKeys(work, [base, process.versions, request.release]));
  } catch { log("bundle cache unavailable, compiling from source"); }
  try {
    keys.monitor = digest([base, target, monitorInputs(work, env), nativeTools(env, work)]);
  } catch { log("native cache unavailable, compiling from source"); }

  for (const name of units) {
    const receipt = previous[name];
    if (!receipt || receipt.key !== keys[name]) continue;
    const source = slotPath(name, receipt.slot);
    const scratch = path.join(temp, "restore-" + name);
    try {
      // Copy and hash the very same reads. Nothing from the slot reaches WORK
      // until the complete private copy matches the owner's expected digest.
      if (treeHash(source, { copyTo: scratch }) !== receipt.digest) throw new Error("digest mismatch");
      if (name === "server" && fs.lstatSync(path.join(scratch, "client"), { throwIfNoEntry: false })) {
        throw new Error("unexpected assembled client");
      }
      const dest = destination(work, paths[name]);
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error("output already exists");
      fs.renameSync(scratch, dest);
      hits[name] = true;
      saved[name] = receipt;
    } catch {
      log("discarding invalid " + name + " cache, compiling from source");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  log("incremental compilation: " + units.map((name) => name + (hits[name] ? " hit" : " rebuild")).join(", "));
  return {
    hits,
    // Keep the last accepted slot intact until the owner publishes a receipt
    // for the other slot. A crash or failed check can only leave a cache miss.
    capture() {
      for (const name of units) {
        if (hits[name] || !keys[name]) continue;
        const slot = request.slots?.[name] === 0 ? 1 : 0;
        const dest = slotPath(name, slot);
        try {
          plainDir(cache);
          fs.rmSync(dest, { recursive: true, force: true });
          const src = destination(work, paths[name]);
          if (name !== "monitor") plainDir(src);
          else if (!fs.lstatSync(src).isFile()) throw new Error("missing binary");
          // The CLI joins the current web output with the current server on
          // every build. Never restore the previous check's assembled client.
          const hash = treeHash(src, {
            copyTo: dest,
            skip: name === "server" ? (rel) => rel === "client" : undefined,
            // Cargo hard-links release binaries to target/deps. Copy the bytes
            // to a new inode. Slot reads always require a single link.
            cargoBinary: name === "monitor",
          });
          saved[name] = { slot, key: keys[name], digest: hash };
        } catch {
          log("could not cache " + name);
          try {
            plainDir(cache);
            fs.rmSync(dest, { recursive: true, force: true });
          } catch { /* a cache failure never authorizes a slot */ }
        }
      }
      return { scope: request.scope, units: saved };
    },
  };
}
