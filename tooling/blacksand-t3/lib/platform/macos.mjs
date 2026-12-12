// macOS: unsigned .app build, signed locally with the shared identity, installed
// to /Applications (or ~/Applications), scheduled with launchd.

import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { progress } from "../events.mjs";
import { ensureRequestDir, publishShared } from "../shared-dir.mjs";
import {
  LAUNCHER,
  STATE,
  WORK,
  capture,
  findPaths,
  log,
  redact,
  run,
  stableNodePath,
  trackStageDirs,
  UPDATE_REQUESTS,
} from "../util.mjs";
import { isDesktopCommand } from "./app.mjs";
import { launchdUpdateJob } from "./jobs.mjs";

/**
 * Where the app installs: /Applications when this account can write it (an admin
 * can), so every account on the Mac runs the same build: the desktop, and the
 * agent accounts SSH starts servers in (lib/files/ssh-runner-blacksand.sh looks
 * there first). Otherwise your own ~/Applications. BLACKSAND_T3_APPS overrides, for
 * the ui role only: agent accounts look in /Applications (lib/install-config.mjs).
 */
function appsDir() {
  if (process.env.BLACKSAND_T3_APPS) return process.env.BLACKSAND_T3_APPS;
  try {
    fs.accessSync("/Applications", fs.constants.W_OK);
    return "/Applications";
  } catch {
    return path.join(os.homedir(), "Applications");
  }
}

const APPS = appsDir();
const APP = path.join(APPS, "T3 Code (blacksand).app");
const APP_STAGED = path.join(APPS, ".T3 Code (blacksand).new.app");
// A verified build waiting for the running app to restart.
const APP_PENDING = path.join(APPS, ".T3 Code (blacksand).pending.app");
const APP_PREVIOUS = path.join(APPS, ".T3 Code (blacksand).previous.app");
const APP_OUTGOING = path.join(APPS, ".T3 Code (blacksand).outgoing.app");
const UPDATE_LABEL = "run.blacksand.update";
// The host role's updater: a LaunchDaemon running as you, so it keeps running
// with nobody logged in (agent accounts' sessions don't keep yours alive).
const DAEMON_PLIST = `/Library/LaunchDaemons/${UPDATE_LABEL}.plist`;
// What every account here shares with the updater (lib/shared-dir.mjs).
const SHARED_DIR = path.dirname(UPDATE_REQUESTS);

const SIGNING_KEYCHAIN = path.join(STATE, "signing.keychain-db");
const SIGNING_KEYCHAIN_PASS = path.join(STATE, "signing.keychain-pass");
const SIGNING_CN = "Blacksand T3 Local Signing";
const OP_ITEM = "Blacksand T3 code signing";
// What 1Password holds: a signing bundle, the p12 with the passphrase it was
// exported with. 1Password is what protects it; the passphrase exists only
// because `security import` rejects passphrase-less p12s, so each bundle gets a
// random one of its own and no passphrase is ever in source.
const BUNDLE_SCHEMA = "run.blacksand.signing-bundle/1";
const BUNDLE_FILE = "blacksand-signing.json";
// A bundle stored before bundles carried their passphrase is a bare p12 file.
// `signing import` reads its passphrase from this variable and stores the
// bundle again with it, so it's needed once.
const LEGACY_PASSPHRASE_ENV = "BLACKSAND_T3_SIGNING_PASSPHRASE";
// How a passphrase reaches openssl: in its environment, never its command line.
const PASS_ENV = "BLACKSAND_T3_P12_PASS";
const newPassphrase = () => crypto.randomBytes(24).toString("base64url");
const withPass = (pass) => ({ env: { ...process.env, [PASS_ENV]: pass } });

// ---------------------------------------------------------------- signing --
// macOS Keychain grants check the app twice: its code requirement (stable for
// any certificate-signed build) and its "partition", which is the team ID for
// Apple-issued certificates but the per-build cdhash for anything else. So only
// an Apple-issued identity (a free Apple Development certificate is enough)
// stops the Safe Storage prompts after updates. The self-signed identity
// remains as a fallback. The identity lives in a dedicated keychain so the
// scheduled job can sign without prompts, and travels between Macs via 1Password.

const APPLE_IDENTITY = /^(Apple Development|Developer ID Application): /;

/** Code-signing identities in a keychain, as [{ hash, name }]; `validOnly` needs a full chain. */
function listIdentities(keychain, { validOnly = true } = {}) {
  const args = ["find-identity", ...(validOnly ? ["-v"] : []), "-p", "codesigning", keychain];
  const out = childProcess.spawnSync("security", args, { encoding: "utf8" }).stdout ?? "";
  const section = validOnly ? out : out.split("Valid identities only")[0];
  return [...section.matchAll(/\b([0-9A-F]{40})\b "([^"]+)"/g)].map(([, hash, name]) => ({ hash, name }));
}

const pemsIn = (keychain) =>
  childProcess.spawnSync("security", ["find-certificate", "-a", "-Z", "-p", keychain], { encoding: "utf8", maxBuffer: 64 << 20 }).stdout ?? "";

/**
 * Whether an identity's certificate is unexpired and chains to a macOS root
 * through the intermediate kept in the signing keychain. `find-identity -v`
 * can't tell (it builds chains from the user's search list, which excludes
 * that keychain), and `security verify-cert` may check revocation online.
 */
function chainsToApple({ hash }) {
  const signing = pemsIn(SIGNING_KEYCHAIN);
  const leaf = new RegExp(`SHA-1 hash: ${hash}\\n(-----BEGIN CERTIFICATE-----[\\s\\S]+?-----END CERTIFICATE-----)`).exec(signing)?.[1];
  if (!leaf) return false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-chain-"));
  try {
    const only = (text) => (text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).join("\n") + "\n";
    fs.writeFileSync(path.join(tmp, "leaf.pem"), leaf + "\n");
    fs.writeFileSync(path.join(tmp, "intermediates.pem"), only(signing));
    fs.writeFileSync(path.join(tmp, "roots.pem"), only(pemsIn("/System/Library/Keychains/SystemRootCertificates.keychain")));
    // -ignore_critical: LibreSSL doesn't know Apple's critical developer-certificate extension.
    const args = ["verify", "-ignore_critical", "-CAfile", path.join(tmp, "roots.pem"), "-untrusted", path.join(tmp, "intermediates.pem"), path.join(tmp, "leaf.pem")];
    return childProcess.spawnSync("/usr/bin/openssl", args, { stdio: "ignore" }).status === 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * One `security` subcommand that takes the signing keychain's password, with its
 * command line read from stdin (`security -i`), so the password never shows in a
 * process listing, an error or the log. Throws on failure unless `check` is false;
 * returns whether it worked.
 */
function securityWithPassword(args, pass, { check = true } = {}) {
  if (args.some((arg) => /["\\\n]/.test(arg))) throw new Error(`security ${args[0]}: an argument holds a quote, backslash or newline`);
  const result = childProcess.spawnSync("security", ["-i"], { input: `${args.map((arg) => `"${arg}"`).join(" ")}\n`, encoding: "utf8" });
  if (result.status !== 0 && check) throw new Error(`security ${args[0]} failed: ${redact(result.stderr || result.error?.message, [pass]).trim()}`);
  return result.status === 0;
}

function signingIdentity() {
  if (!fs.existsSync(SIGNING_KEYCHAIN) || !fs.existsSync(SIGNING_KEYCHAIN_PASS)) return null;
  const pass = fs.readFileSync(SIGNING_KEYCHAIN_PASS, "utf8").trim();
  securityWithPassword(["unlock-keychain", "-p", pass, SIGNING_KEYCHAIN], pass, { check: false });
  const apple = listIdentities(SIGNING_KEYCHAIN, { validOnly: false }).find((id) => APPLE_IDENTITY.test(id.name) && chainsToApple(id));
  return apple ?? listIdentities(SIGNING_KEYCHAIN).find((id) => id.name === SIGNING_CN) ?? null;
}

function sign(appPath) {
  const identity = signingIdentity();
  if (!identity) {
    throw new Error("no configured signing identity; run `blacksand t3 signing adopt` or `signing import` before staging the app");
  }
  // codesign only resolves identities (and Apple's intermediate) from keychains
  // on the user search list, even with --keychain. Add ours for this one call.
  const searchList = capture("security", ["list-keychains", "-d", "user"])
    .split("\n")
    .map((line) => line.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  run("security", ["list-keychains", "-d", "user", "-s", ...searchList, SIGNING_KEYCHAIN]);
  try {
    // --timestamp=none: never contact Apple's timestamp server.
    run("codesign", ["--force", "--deep", "--timestamp=none", "--keychain", SIGNING_KEYCHAIN, "--sign", identity.hash, appPath]);
  } finally {
    run("security", ["list-keychains", "-d", "user", "-s", ...searchList]);
  }
  log(`signed with ${identity.name} (${identity.hash.slice(0, 10)})`);
}

function requireOp() {
  if (childProcess.spawnSync("op", ["--version"]).status !== 0) {
    throw new Error(
      "1Password CLI not found. Install it (brew install --cask 1password-cli), then in 1Password → Settings → Developer enable \"Integrate with 1Password CLI\".",
    );
  }
}

const openssl = (args, opts = {}) => run("/usr/bin/openssl", args, { stdio: "ignore", ...opts });
const isSelfSigned = (certPem) => subjectOf(certPem) === issuerOf(certPem);

/** Writes a signing bundle: the p12 and its passphrase, as one file for 1Password. */
function writeBundle(file, p12, passphrase) {
  const bundle = { schema: BUNDLE_SCHEMA, passphrase, p12: fs.readFileSync(p12).toString("base64") };
  fs.writeFileSync(file, JSON.stringify(bundle) + "\n", { mode: 0o600 });
  return file;
}

/**
 * Reads a signing bundle fetched from 1Password into `tmp`: { p12, passphrase,
 * legacy }. A bare p12 (a bundle from before they carried a passphrase) takes its
 * passphrase from BLACKSAND_T3_SIGNING_PASSPHRASE.
 */
function readBundle(file, tmp) {
  const bytes = fs.readFileSync(file);
  const p12 = path.join(tmp, "blacksand-signing.p12");
  let bundle = null;
  try {
    bundle = JSON.parse(bytes.toString("utf8"));
  } catch {}
  if (bundle !== null) {
    if (bundle?.schema !== BUNDLE_SCHEMA || typeof bundle.passphrase !== "string" || !bundle.passphrase || typeof bundle.p12 !== "string") {
      throw new Error(`"${OP_ITEM}" in 1Password isn't a signing bundle this version reads`);
    }
    fs.writeFileSync(p12, Buffer.from(bundle.p12, "base64"), { mode: 0o600 });
    return { p12, passphrase: bundle.passphrase, legacy: false };
  }
  const passphrase = process.env[LEGACY_PASSPHRASE_ENV];
  if (!passphrase) {
    throw new Error(
      `"${OP_ITEM}" in 1Password was stored before signing bundles carried their passphrase. Set ${LEGACY_PASSPHRASE_ENV} to the passphrase it was made with and run \`blacksand t3 signing import\` again: it stores the bundle again with its passphrase, so you need the variable once. Or replace the item with \`blacksand t3 signing adopt\`.`,
    );
  }
  fs.writeFileSync(p12, bytes, { mode: 0o600 });
  return { p12, passphrase, legacy: true };
}

/** Stores a signing bundle in 1Password as OP_ITEM, replacing the item if `exists`. */
function storeBundle(file, exists, vaultArgs) {
  log(`${exists ? "replacing" : "storing"} "${OP_ITEM}" in 1Password (approve in the 1Password app)`);
  if (exists) run("op", ["document", "edit", OP_ITEM, file, "--file-name", BUNDLE_FILE, ...vaultArgs]);
  else run("op", ["document", "create", file, "--title", OP_ITEM, "--file-name", BUNDLE_FILE, ...vaultArgs]);
}

/** Imports a p12 into the dedicated keychain; trusts it for code signing if self-signed. */
function installIdentity(p12, passphrase) {
  if (!fs.existsSync(SIGNING_KEYCHAIN)) {
    const pass = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(SIGNING_KEYCHAIN_PASS, pass, { mode: 0o600 });
    securityWithPassword(["create-keychain", "-p", pass, SIGNING_KEYCHAIN], pass);
    // No auto-lock timeout; `sign` unlocks it with the stored password anyway.
    run("security", ["set-keychain-settings", SIGNING_KEYCHAIN]);
  }
  const pass = fs.readFileSync(SIGNING_KEYCHAIN_PASS, "utf8").trim();
  securityWithPassword(["unlock-keychain", "-p", pass, SIGNING_KEYCHAIN], pass);
  securityWithPassword(["import", p12, "-k", SIGNING_KEYCHAIN, "-P", passphrase, "-T", "/usr/bin/codesign"], passphrase);
  securityWithPassword(["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", pass, SIGNING_KEYCHAIN], pass, { check: false });
  const certPem = path.join(path.dirname(p12), "cert.pem");
  openssl(["pkcs12", "-in", p12, "-clcerts", "-nokeys", "-passin", `env:${PASS_ENV}`, "-out", certPem], withPass(passphrase));
  if (isSelfSigned(certPem)) {
    log("trusting the self-signed certificate for code signing (macOS will ask for your password once)");
    run("security", ["add-trusted-cert", "-r", "trustRoot", "-p", "codeSign", "-k", SIGNING_KEYCHAIN, certPem]);
  }
  const identity = signingIdentity();
  if (!identity) throw new Error("certificate imported but codesign still sees no valid identity");
  log(`signing identity ready: ${identity.name} (${identity.hash.slice(0, 10)})`);
}

/** Splits `openssl pkcs12 -nodes` output into PEM blocks with their localKeyID. */
function pemBlocks(text) {
  return [...text.matchAll(/(?:Bag Attributes[\s\S]*?localKeyID: ([0-9A-F ]+)[\s\S]*?)?(-----BEGIN ([A-Z ]+)-----[\s\S]+?-----END \3-----)/g)].map(
    ([, keyId, pem, type]) => ({ keyId: keyId?.trim() ?? null, pem: pem + "\n", type }),
  );
}

const subjectOf = (pem) => capture("/usr/bin/openssl", ["x509", "-in", pem, "-noout", "-subject"]).replace(/^subject=\s*/, "");
const issuerOf = (pem) => capture("/usr/bin/openssl", ["x509", "-in", pem, "-noout", "-issuer"]).replace(/^issuer=\s*/, "");

/** The certificate that issued `certPem`, from the macOS keychains, or null. */
function issuerFromKeychains(certPem, tmp) {
  const issuer = issuerOf(certPem);
  const keychains = [
    path.join(os.homedir(), "Library", "Keychains", "login.keychain-db"),
    "/Library/Keychains/System.keychain",
    "/System/Library/Keychains/SystemRootCertificates.keychain",
  ];
  for (const keychain of keychains) {
    const all = childProcess.spawnSync("security", ["find-certificate", "-a", "-p", keychain], { encoding: "utf8" }).stdout ?? "";
    for (const [pem] of all.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)) {
      const candidate = path.join(tmp, "candidate.pem");
      fs.writeFileSync(candidate, pem + "\n");
      if (subjectOf(candidate) === issuer) return pem + "\n";
    }
  }
  return null;
}

/**
 * Apple's intermediate that issued `certPem`. Xcode doesn't always install the
 * current one (WWDR G3); then it's fetched from the URL in the certificate and
 * kept only if Apple's root, from the macOS trust store, verifies it.
 */
function findIssuer(certPem, tmp) {
  const local = issuerFromKeychains(certPem, tmp);
  if (local) return local;
  const text = capture("/usr/bin/openssl", ["x509", "-in", certPem, "-noout", "-text"]);
  const url = /CA Issuers - URI:(\S+)/.exec(text)?.[1];
  if (!url) throw new Error(`couldn't find the issuing certificate (${issuerOf(certPem)}) in your keychains`);
  log(`fetching Apple's intermediate certificate from ${url}`);
  const der = path.join(tmp, "issuer.der");
  const intermediate = path.join(tmp, "issuer.pem");
  run("curl", ["-fsSL", "--max-time", "30", "-o", der, url]);
  openssl(["x509", "-inform", "DER", "-in", der, "-out", intermediate]);
  if (subjectOf(intermediate) !== issuerOf(certPem)) throw new Error(`${url} isn't the certificate that issued yours`);
  const root = issuerFromKeychains(intermediate, tmp);
  if (!root) throw new Error(`no trusted root for ${subjectOf(intermediate)}`);
  const rootPem = path.join(tmp, "root.pem");
  fs.writeFileSync(rootPem, root);
  openssl(["verify", "-CAfile", rootPem, intermediate]);
  return fs.readFileSync(intermediate, "utf8");
}

/**
 * Takes the Apple Development (or Developer ID) identity Xcode created in the
 * login keychain, bundles it with Apple's intermediate so Macs without Xcode
 * can sign with it, stores it in 1Password and installs it here.
 */
function adoptAppleIdentity(tmp, vaultArgs) {
  const login = path.join(os.homedir(), "Library", "Keychains", "login.keychain-db");
  // Not validOnly: if Xcode didn't install Apple's current intermediate, the
  // identity isn't "valid" here yet; findIssuer supplies it below.
  const apple = listIdentities(login, { validOnly: false }).filter((id) => APPLE_IDENTITY.test(id.name));
  if (!apple.length) {
    throw new Error(
      "no Apple Development certificate in your login keychain. In Xcode: Settings → Accounts → add your Apple ID → Manage Certificates → + → Apple Development",
    );
  }
  const { name } = apple.find((id) => id.name.startsWith("Developer ID")) ?? apple[0];
  log(`exporting "${name}" from your login keychain (macOS asks to allow the export)`);
  const exported = path.join(tmp, "exported.p12");
  const exportPass = newPassphrase();
  securityWithPassword(["export", "-k", login, "-t", "identities", "-f", "pkcs12", "-P", exportPass, "-o", exported], exportPass);
  const blocks = pemBlocks(
    capture("/usr/bin/openssl", ["pkcs12", "-in", exported, "-nodes", "-passin", `env:${PASS_ENV}`], { maxBuffer: 16 << 20, ...withPass(exportPass) }),
  );
  const cert = blocks.find((block) => {
    if (block.type !== "CERTIFICATE") return false;
    const file = path.join(tmp, "probe.pem");
    fs.writeFileSync(file, block.pem);
    return capture("/usr/bin/openssl", ["x509", "-in", file, "-noout", "-subject"]).includes(`CN=${name}`);
  });
  const key = blocks.find((block) => block.type.endsWith("PRIVATE KEY") && block.keyId && block.keyId === cert?.keyId);
  if (!cert || !key) throw new Error(`couldn't find the certificate and key for "${name}" in the export`);
  const certPem = path.join(tmp, "leaf.pem");
  const keyPem = path.join(tmp, "key.pem");
  const chainPem = path.join(tmp, "chain.pem");
  fs.writeFileSync(certPem, cert.pem);
  fs.writeFileSync(keyPem, key.pem, { mode: 0o600 });
  fs.writeFileSync(chainPem, findIssuer(certPem, tmp));
  const p12 = path.join(tmp, "blacksand-signing.p12");
  const passphrase = newPassphrase();
  openssl(["pkcs12", "-export", "-inkey", keyPem, "-in", certPem, "-certfile", chainPem, "-name", name, "-out", p12, "-passout", `env:${PASS_ENV}`], withPass(passphrase));
  const exists = childProcess.spawnSync("op", ["item", "get", OP_ITEM, ...vaultArgs], { stdio: "ignore" }).status === 0;
  storeBundle(writeBundle(path.join(tmp, BUNDLE_FILE), p12, passphrase), exists, vaultArgs);
  return { p12, passphrase };
}

function createSelfSigned(tmp, vaultArgs) {
  if (childProcess.spawnSync("op", ["item", "get", OP_ITEM, ...vaultArgs], { stdio: "ignore" }).status === 0) {
    throw new Error(`"${OP_ITEM}" already exists in 1Password; use \`blacksand t3 signing import\``);
  }
  const cnf = path.join(tmp, "cert.cnf");
  fs.writeFileSync(
    cnf,
    [
      "[req]", "distinguished_name = dn", "x509_extensions = ext", "prompt = no",
      "[dn]", `CN = ${SIGNING_CN}`,
      "[ext]", "basicConstraints = critical,CA:false", "keyUsage = critical,digitalSignature",
      "extendedKeyUsage = critical,codeSigning",
    ].join("\n"),
  );
  const key = path.join(tmp, "key.pem");
  const cert = path.join(tmp, "cert-init.pem");
  const p12 = path.join(tmp, "blacksand-signing.p12");
  const passphrase = newPassphrase();
  openssl(["req", "-x509", "-newkey", "rsa:3072", "-nodes", "-keyout", key, "-out", cert, "-days", "3650", "-config", cnf]);
  openssl(["pkcs12", "-export", "-inkey", key, "-in", cert, "-out", p12, "-passout", `env:${PASS_ENV}`], withPass(passphrase));
  storeBundle(writeBundle(path.join(tmp, BUNDLE_FILE), p12, passphrase), false, vaultArgs);
  return { p12, passphrase };
}

async function cmdSigning(opts, sub) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-signing-"));
  try {
    if (sub === "status") {
      const identity = signingIdentity();
      console.log(identity ? `signing: ${identity.name} (${identity.hash})` : "signing: not set up (signing required)");
      return;
    }
    requireOp();
    const vaultArgs = opts.vault ? ["--vault", opts.vault] : [];
    let bundle;
    if (sub === "adopt") {
      bundle = adoptAppleIdentity(tmp, vaultArgs);
    } else if (sub === "init") {
      bundle = createSelfSigned(tmp, vaultArgs);
    } else if (sub === "import") {
      const fetched = path.join(tmp, "fetched");
      log(`fetching "${OP_ITEM}" from 1Password (approve in the 1Password app)`);
      run("op", ["document", "get", OP_ITEM, "--out-file", fetched, ...vaultArgs]);
      bundle = readBundle(fetched, tmp);
    } else {
      throw new Error("usage: blacksand t3 signing adopt|import|init|status [--vault <name>]");
    }
    installIdentity(bundle.p12, bundle.passphrase);
    // A bare p12 imported with the variable's passphrase is stored again as a
    // bundle with it, so the next import needs no variable.
    if (bundle.legacy) storeBundle(writeBundle(path.join(tmp, BUNDLE_FILE), bundle.p12, bundle.passphrase), true, vaultArgs);
    console.log("Builds from the next `blacksand t3 update` on are signed with it.");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------- launchd --

const agentPlist = (label) => path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);

function removeAgent(label) {
  childProcess.spawnSync("launchctl", ["bootout", `gui/${process.getuid()}`, agentPlist(label)]);
  fs.rmSync(agentPlist(label), { force: true });
}

/** Installs the root-owned daemon plist and (re)starts it; sudo asks for your password unless install.sh just did. */
function installDaemon(content) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-daemon-"));
  try {
    const file = path.join(tmp, path.basename(DAEMON_PLIST));
    fs.writeFileSync(file, content);
    run("plutil", ["-lint", "-s", file]);
    run("sudo", ["install", "-o", "root", "-g", "wheel", "-m", "644", file, DAEMON_PLIST]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  childProcess.spawnSync("sudo", ["launchctl", "bootout", `system/${UPDATE_LABEL}`], { stdio: "ignore" });
  run("sudo", ["launchctl", "bootstrap", "system", DAEMON_PLIST]);
}

function removeDaemon() {
  if (!fs.existsSync(DAEMON_PLIST)) return;
  childProcess.spawnSync("sudo", ["launchctl", "bootout", `system/${UPDATE_LABEL}`], { stdio: "ignore" });
  run("sudo", ["rm", "-f", DAEMON_PLIST]);
}

// --------------------------------------------------------------- platform --

export default {
  name: "macOS",
  installedPath: APP,
  pendingPath: APP_PENDING,
  // Where stage() puts a build it verifies before it installs or becomes the pending one.
  stagedPath: APP_STAGED,

  /** How to run an app bundle's own server: its Electron binary as Node, on the server in app.asar. */
  serverOf(appPath) {
    const macos = path.join(appPath, "Contents", "MacOS");
    const exec = fs.existsSync(macos) ? fs.readdirSync(macos).map((name) => path.join(macos, name))[0] : null;
    const entry = path.join(appPath, "Contents", "Resources", "app.asar", "apps", "server", "dist", "bin.mjs");
    return exec && fs.existsSync(path.join(appPath, "Contents", "Resources", "app.asar")) ? { exec, entry, electron: true } : null;
  },

  /**
   * The preview's sandbox (lib/preview.mjs): `sandbox-exec` lets the process and
   * everything it starts reach localhost and nothing else (no DNS either), and
   * write only under `scratch`. macOS won't run setuid programs in a sandbox, so
   * `exec` maps the one upstream needs (/bin/ps) to an unprivileged, ad-hoc
   * signed copy in `scratch`. Returns { wrap(command, args), exec }.
   */
  sandbox(scratch) {
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny network-outbound)",
      '(allow network-outbound (remote ip "localhost:*"))',
      "(deny file-write*)",
      `(allow file-write* (subpath ${JSON.stringify(scratch)}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    ].join("\n");
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const exec = {};
    for (const program of ["/bin/ps"]) {
      const copy = path.join(bin, path.basename(program));
      fs.copyFileSync(program, copy);
      if (childProcess.spawnSync("codesign", ["--force", "--sign", "-", copy], { stdio: "ignore" }).status === 0) exec[program] = copy;
    }
    return { wrap: (command, args) => ["/usr/bin/sandbox-exec", ["-p", profile, command, ...args]], exec };
  },

  /** Whether the desktop app runs from the installed bundle, in any account (servers don't count: lib/platform/app.mjs). */
  isRunning() {
    const processes = childProcess.spawnSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" }).stdout ?? "";
    return processes.split("\n").some((line) => isDesktopCommand(line.trim(), `${APP}/Contents/MacOS/`));
  },

  buildArgs: () => ["--platform", "mac", "--target", "dir", "--arch", process.arch === "arm64" ? "arm64" : "x64", "--keep-stage"],

  beginBuild() {
    const stages = trackStageDirs("mac");
    return {
      tmpdir: stages.tmpdir,
      findArtifact() {
        const [app] = findPaths([path.join(WORK, "release"), ...stages.ours()], (entry) => entry.isDirectory() && entry.name === "T3 Code (blacksand).app");
        if (!app) throw new Error("build finished but no 'T3 Code (blacksand).app' was found");
        return app;
      },
      cleanup: stages.cleanup,
    };
  },

  stage(appPath) {
    fs.mkdirSync(APPS, { recursive: true });
    fs.rmSync(APP_STAGED, { recursive: true, force: true });
    const copied = run("ditto", [appPath, APP_STAGED], { encoding: "utf8", stdio: ["ignore", 2, "pipe"] });
    if (copied.stderr?.trim()) throw new Error(`ditto reported an incomplete app copy: ${copied.stderr.trim().split("\n")[0]}`);
    // Our own artifact; make sure Gatekeeper doesn't treat it as downloaded.
    childProcess.spawnSync("xattr", ["-dr", "com.apple.quarantine", APP_STAGED]);
    progress("signing");
    sign(APP_STAGED);
    return APP_STAGED;
  },

  scanRoots: (staged) => [path.join(staged, "Contents", "Resources")],

  /** The app folders an install or rollback moves between (lib/platform/app.mjs). */
  slots: { installed: APP, previous: APP_PREVIOUS, outgoing: APP_OUTGOING },

  /** After a build went in: nothing more on macOS. */
  afterActivate() {},

  launch() {
    if (!fs.existsSync(APP)) throw new Error(`${APP} is not installed; run \`blacksand t3 update\` first`);
    // `open` hands the app the caller's environment; drop what a shell inside the
    // official T3 Code carries (ELECTRON_RUN_AS_NODE would start it as plain Node).
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ELECTRON_|T3CODE_)/.test(key)));
    run("open", ["-a", APP], { env });
  },

  /**
   * `weekday`: 0 (Sunday) to 6 for weekly, null for daily, "hourly" for every hour.
   * The job also runs whenever a server here drops an update request. `role`
   * "host" (install.sh --role host): a LaunchDaemon running as you, which needs
   * no login; otherwise a LaunchAgent in your login session.
   */
  schedule(hour, weekday = null, { role = "ui" } = {}) {
    ensureRequestDir(UPDATE_REQUESTS);
    const daemon = role === "host" ? { user: os.userInfo().username, home: os.homedir() } : null;
    const content = launchdUpdateJob({
      label: UPDATE_LABEL,
      node: stableNodePath(),
      launcher: LAUNCHER,
      pathEnv: process.env.PATH ?? "/usr/bin:/bin",
      state: STATE,
      requests: UPDATE_REQUESTS,
      hour,
      weekday,
      daemon,
    });
    if (daemon) {
      removeAgent(UPDATE_LABEL);
      installDaemon(content);
      return;
    }
    removeDaemon();
    const plist = agentPlist(UPDATE_LABEL);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, content);
    childProcess.spawnSync("launchctl", ["bootout", `gui/${process.getuid()}`, plist]);
    run("launchctl", ["bootstrap", `gui/${process.getuid()}`, plist]);
  },

  unschedule() {
    removeAgent(UPDATE_LABEL);
    removeDaemon();
  },

  /** "LaunchDaemon" or "LaunchAgent", whichever is loaded; false for neither. */
  isScheduled() {
    const loaded = (target) => childProcess.spawnSync("launchctl", ["print", target], { stdio: "ignore" }).status === 0;
    if (loaded(`system/${UPDATE_LABEL}`)) return "LaunchDaemon";
    return loaded(`gui/${process.getuid()}/${UPDATE_LABEL}`) ? "LaunchAgent" : false;
  },

  /** Servers in agent accounts can't fetch this; they copy what the updater publishes (lib/files/ssh-runner-blacksand.sh). */
  shareWithAccounts: (name, content) => publishShared(SHARED_DIR, name, content),

  requestsDir: UPDATE_REQUESTS,

  notify(title, message) {
    if (process.env.BLACKSAND_T3_HEADLESS) return;
    childProcess.spawnSync("osascript", [
      "-e",
      `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`,
    ]);
  },

  statusLines() {
    const identity = signingIdentity();
    if (!identity) return ["signing:   required (run `blacksand t3 signing adopt` or `signing import`)"];
    const note = APPLE_IDENTITY.test(identity.name) ? "" : " (self-signed: Keychain prompts after each update)";
    return [`signing:   ${identity.name} (${identity.hash.slice(0, 10)})${note}`];
  },

  /** Fails fast (<1 s) before fetching/building when no macOS signing identity is configured. */
  checkSigningReady() {
    if (!signingIdentity()) {
      throw new Error("no configured signing identity; run `blacksand t3 signing adopt` or `signing import` before updating");
    }
  },

  commands: { signing: cmdSigning },
};
