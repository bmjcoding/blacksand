// node --test test/: the network tripwire (lib/files/tripwire.cjs) on network clients
// run as programs. A client is known by the program that really runs (not the argv[0]
// it's shown as, nor a link's name), looked up where the child would look (env PATH=,
// -C, -P; a shell's PATH=; execve's cwd), through wrappers, shells and env -S; a form
// the tripwire can't read is refused as unreadable. Upstream's own launch lines still
// run. Each case is tried for real against local receivers (test/tripwire-fixtures.mjs):
// it must be logged and reach nothing.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { CURL, receivers, scratch, tripped, trippedBatch } from "./tripwire-fixtures.mjs";

const ZSH = ["/bin/zsh", "/usr/bin/zsh"].find((file) => fs.existsSync(file));
const cp = 'require("node:child_process")';
const quiet = ["-q", "-s", "--max-time", "3"];

/**
 * Code that spawns `file args` in a process group of its own (a line may `kill 0`)
 * with a pipe on fd 3 (Claude's watcher reads it), and awaits its exit.
 */
const spawned = (file, args) =>
  `await new Promise((resolve) => {
     const c = ${cp}.spawn(${JSON.stringify(file)}, ${JSON.stringify(args)}, { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] });
     const done = () => { clearTimeout(t); c.stdio[3]?.destroy(); resolve(); };
     c.on("error", done);
     c.on("exit", done);
     const t = setTimeout(() => { try { process.kill(-c.pid, "SIGKILL"); } catch {} done(); }, 8000);
   });`;

/** Runs every case ({ name: code }) in one tripwired process; each must be logged once as an exec matching `pattern`, and nothing may reach the receivers. */
async function assertBlocked(net, cases, pattern = /^curl /, options = {}) {
  const results = await trippedBatch(cases, options);
  for (const name of Object.keys(cases)) {
    const attempts = results[name];
    assert.equal(attempts.length, 1, `${name}: ${JSON.stringify(attempts)}`);
    assert.equal(attempts[0].kind, "exec", name);
    assert.match(attempts[0].host, pattern, `${name}: ${attempts[0].host}`);
  }
  assert.deepEqual(net.seen.http, []);
}

/** A scratch dir with bin/helper, a link to curl. */
function helperDir() {
  const dir = scratch("bin");
  fs.mkdirSync(path.join(dir, "bin"));
  fs.symlinkSync(CURL, path.join(dir, "bin", "helper"));
  return dir;
}

describe("tripwire exec", { concurrency: true }, () => {
test("curl behind env, exec or a shell wrapper, or given only a config file, is blocked; asking its version isn't an attempt", { skip: !CURL && "no curl" }, async () => {
  const net = await receivers();
  const config = path.join(scratch("curl"), "curl.conf");
  fs.writeFileSync(config, `url = "${net.url("config")}"\nmax-time = 3\nsilent\n`);
  try {
    const results = await trippedBatch({
      env: `${cp}.spawnSync("/usr/bin/env", ["curl", "--max-time", "3", "-s", ${JSON.stringify(net.url("env"))}]);`,
      envIgnore: `${cp}.spawnSync("/usr/bin/env", ["-i", "A=1", "curl", "-s", ${JSON.stringify(net.url("env-i"))}]);`,
      exec: `try { ${cp}.execSync(${JSON.stringify(`exec /usr/bin/curl --max-time 3 -s ${net.url("exec")}`)}); } catch {}`,
      config: `${cp}.spawnSync("curl", ["-q", ${JSON.stringify(`-K${config}`)}]);`,
      wrapped: `${cp}.spawnSync("/bin/sh", ["-lc", ${JSON.stringify(`X=1 nohup timeout 5 curl -s ${net.url("wrapped")}`)}]);`,
      substituted: `${cp}.spawnSync("/bin/sh", ["-c", ${JSON.stringify(`echo $(curl -s ${net.url("subst")})`)}]);`,
      version: `${cp}.spawnSync("curl", ["--version"]); ${cp}.spawnSync("/bin/sh", ["-c", "command -v curl >/dev/null"]);`,
    });
    for (const name of ["env", "envIgnore", "exec", "config", "wrapped", "substituted"]) {
      assert.equal(results[name].length, 1, `${name}: ${JSON.stringify(results[name])}`);
      assert.equal(results[name][0].kind, "exec", name);
      assert.match(results[name][0].host, /^curl /, `${name}: ${results[name][0].host}`);
    }
    assert.deepEqual(results.version, []);
    assert.deepEqual(net.seen.http, []);
  } finally {
    await net.close();
  }
});

test("curl is known by the program that runs: argv0, a sync shell command line, env -S, a link, process.execve", { skip: !CURL && "no curl" }, async () => {
  const net = await receivers();
  const bin = path.join(helperDir(), "bin");
  const url = (name) => JSON.stringify(net.url(name));
  const args = `${JSON.stringify(quiet).slice(1, -1)}`;
  try {
    await assertBlocked(net, {
      argv0: `await new Promise((r) => { const c = ${cp}.spawn(${JSON.stringify(CURL)}, [${args}, ${url("argv0")}], { argv0: "helper" }); c.on("error", r); c.on("exit", r); });`,
      argv0Sync: `${cp}.spawnSync(${JSON.stringify(CURL)}, [${args}, ${url("argv0-sync")}], { argv0: "helper" });`,
      syncShell: `${cp}.spawnSync(${JSON.stringify(`${CURL} -q -s --max-time 3 ${net.url("sync-shell")}`)}, { shell: true });`,
      execFileShell: `try { ${cp}.execFileSync("curl", [${args}, ${url("exec-file-shell")}], { shell: "/bin/bash" }); } catch {}`,
      envSplit: `await new Promise((r) => { const c = ${cp}.spawn("/usr/bin/env", ["-S", ${JSON.stringify(`curl -q -s --max-time 3 ${net.url("env-split")}`)}]); c.on("error", r); c.on("exit", r); });`,
      envSplitAttached: `${cp}.spawnSync("/usr/bin/env", ["-iS'curl' -q", "-s", ${url("env-split-attached")}]);`,
      envSplitInShell: `${cp}.spawnSync("/bin/sh", ["-c", ${JSON.stringify(`env -S "curl -q -s" ${net.url("env-split-shell")}`)}]);`,
      link: `${cp}.spawnSync(${JSON.stringify(path.join(bin, "helper"))}, [${args}, ${url("link")}]);`,
      linkOnPath: `${cp}.spawnSync("helper", [${args}, ${url("link-path")}], { env: { PATH: ${JSON.stringify(`${bin}:/usr/bin:/bin`)} } });`,
      execve: `try { process.execve(${JSON.stringify(CURL)}, ["innocent", ${args}, ${url("execve")}]); } catch {}`,
    });
  } finally {
    await net.close();
  }
});

test("env PATH=, -i PATH=, -C, --chdir, -P and a shell's PATH= are followed: a curl link found there is blocked", { skip: !CURL && "no curl" }, async () => {
  const net = await receivers();
  const dir = helperDir();
  const bin = path.join(dir, "bin");
  fs.mkdirSync(path.join(dir, "a=b"));
  fs.symlinkSync(CURL, path.join(dir, "a=b", "helper"));
  const cases = {
    envPath: ["/usr/bin/env", [`PATH=${bin}:/usr/bin:/bin`, "helper", ...quiet, net.url("env-path")]],
    envIgnorePath: ["/usr/bin/env", ["-i", `PATH=${bin}`, "helper", ...quiet, net.url("env-i-path")]],
    envCwd: ["/usr/bin/env", ["-C", bin, "./helper", ...quiet, net.url("env-cwd")]],
    envChdir: ["/usr/bin/env", [`--chdir=${dir}`, "bin/helper", ...quiet, net.url("env-chdir")]],
    envCwdRelativePath: ["/usr/bin/env", ["-C", dir, "PATH=bin", "helper", ...quiet, net.url("env-cwd-path")]],
    envSearch: ["/usr/bin/env", ["-P", bin, "helper", ...quiet, net.url("env-search")]],
    envSplitCwd: ["/usr/bin/env", ["-S", `-C ${bin} ./helper -q -s ${net.url("env-split-cwd")}`]],
    // env takes any word with an "=" as an assignment, not only NAME=value.
    envOddAssignment: ["/usr/bin/env", ["a-b=c", CURL, ...quiet, net.url("env-odd")]],
    shellPath: ["/bin/sh", ["-c", `PATH=${bin}:/usr/bin:/bin helper -q -s --max-time 3 ${net.url("shell-path")}`]],
    shellTimePath: ["/bin/sh", ["-c", `time PATH=${bin}:/usr/bin:/bin helper -q -s ${net.url("shell-time-path")}`]],
    // A program whose path has an "=" isn't an assignment.
    equalsInPath: [path.join(dir, "a=b", "helper"), [...quiet, net.url("equals-in-path")]],
  };
  try {
    await assertBlocked(net, Object.fromEntries(Object.entries(cases).map(([name, [file, args]]) => [name, spawned(file, args)])), /^curl /, { cwd: dir, PATH: "/usr/bin:/bin" });
    if (typeof process.execve === "function") {
      // process.execve looks a bare name up in the cwd, not on PATH.
      await assertBlocked(net, { execveCwd: `try { process.execve("helper", ["helper", "-q", "-s", ${JSON.stringify(net.url("execve-cwd"))}]); } catch {}` }, /^curl /, { cwd: bin, PATH: "/usr/bin:/bin" });
    }
  } finally {
    await net.close();
  }
});

test("a command line that changes how its commands are found, or whose command word isn't plain, is refused as unreadable", { skip: !CURL && "no curl" }, async () => {
  const net = await receivers();
  const dir = helperDir();
  const bin = path.join(dir, "bin");
  const url = (name) => net.url(name);
  const cases = {
    cdThen: ["/bin/sh", ["-c", `cd ${bin} && ./helper -q -s ${url("cd")}`]],
    commandCd: ["/bin/sh", ["-c", `command cd ${bin}; ./helper -q -s ${url("command-cd")}`]],
    exportPath: ["/bin/sh", ["-c", `export PATH=${bin}:/usr/bin:/bin; helper -q -s ${url("export")}`]],
    standalonePath: ["/bin/sh", ["-c", `PATH=${bin}:/usr/bin:/bin; helper -q -s ${url("standalone")}`]],
    expandedPath: ["/bin/sh", ["-c", `PATH=${bin}:$PATH helper -q -s ${url("expanded")}`]],
    ...(fs.existsSync("/bin/bash") && { appendedPath: ["/bin/bash", ["-c", `PATH+=:${bin}; helper -q -s ${url("appended")}`]] }),
    expandedEnvCwd: ["/bin/sh", ["-c", `env -C "$HOME/bin" ./helper -q -s ${url("env-home")}`]],
    sourced: ["/bin/sh", ["-c", `. /dev/null; helper -q -s ${url("sourced")}`]],
    aliased: ["/bin/sh", ["-c", `alias h=${CURL}\nh -q -s ${url("alias")}`]],
    variableCommand: ["/bin/sh", ["-c", `c=${CURL}; $c -q -s ${url("variable")}`]],
    quotedInside: ["/bin/sh", ["-c", `cu"r"l -q -s ${url("quoted")}`]],
    escaped: ["/bin/sh", ["-c", `cu\\rl -q -s ${url("escaped")}`]],
    tilde: ["/bin/sh", ["-c", `~/bin/helper -q -s ${url("tilde")}`]],
    glob: ["/bin/sh", ["-c", `${CURL.slice(0, -1)}? -q -s ${url("glob")}`]],
    setPositional: ["/bin/sh", ["-c", `set -- ${CURL} -q -s ${url("set")}; "$@"`]],
    functionArgs: ["/bin/sh", ["-c", `f() { "$@"; }; f ${CURL} -q -s ${url("function")}`]],
    sudoChroot: ["/usr/bin/sudo", ["-n", "-R", "/", CURL, url("sudo-chroot")]],
    ...(ZSH && {
      zshPathArray: [ZSH, ["-c", `path=(${bin} $path); helper -q -s ${url("zsh-path")}`]],
      zshEquals: [ZSH, ["-fc", `=curl -q -s ${url("zsh-equals")}`]],
    }),
  };
  // Wrapper forms the tripwire can't read, through spawnSync.
  const wrappers = {
    envUnknownOption: ["/usr/bin/env", ["--frobnicate", "curl", url("unknown-option")]],
    envSplitDollar: ["/usr/bin/env", ["-S", `curl -q $URL ${url("dollar")}`]],
    envSplitUnbalanced: ["/usr/bin/env", ["-S", `'curl ${url("unbalanced")}`]],
    envSplitEmpty: ["/usr/bin/env", ["-S"]],
    niceUnknownOption: ["nice", ["-x", "curl", url("nice")]],
  };
  try {
    await assertBlocked(
      net,
      {
        ...Object.fromEntries(Object.entries(cases).map(([name, [file, args]]) => [name, spawned(file, args)])),
        ...Object.fromEntries(Object.entries(wrappers).map(([name, [file, args]]) => [name, `${cp}.spawnSync(${JSON.stringify(file)}, ${JSON.stringify(args)});`])),
      },
      /\(unreadable\)/,
      { cwd: dir, home: dir, PATH: "/usr/bin:/bin" },
    );
  } finally {
    await net.close();
  }
});

test('"$@", shift, eval, trap, reserved words and redirections don\'t hide a network client', { skip: !CURL && "no curl" }, async () => {
  const net = await receivers();
  const url = (name) => net.url(name);
  const cases = {
    positional: ["/bin/sh", ["-c", 'exec "$@"', "sh", CURL, "-q", "-s", url("positional")]],
    numbered: ["/bin/sh", ["-c", '"$1" -q -s "$2"', "sh", CURL, url("numbered")]],
    shifted: ["/bin/sh", ["-c", 'shift 2; exec "$@"', "sh", "/usr/bin/true", "x", CURL, "-q", "-s", url("shifted")]],
    ifCondition: ["/bin/sh", ["-c", `if curl -q -s ${url("if")}; then :; fi`]],
    negated: ["/bin/sh", ["-c", `! curl -q -s ${url("negated")}`]],
    loopBody: ["/bin/sh", ["-c", `for host in a; do curl -q -s ${url("loop")}; done`]],
    redirectedFirst: ["/bin/sh", ["-c", `> /dev/null curl -q -s ${url("redirected")}`]],
    evaluated: ["/bin/sh", ["-c", `eval curl -q -s ${url("eval")}`]],
    trapped: ["/bin/sh", ["-c", `trap 'curl -q -s ${url("trap")}' EXIT`]],
    braceGroup: ["/bin/sh", ["-c", `{ curl -q -s ${url("brace")}; } 2>/dev/null`]],
  };
  try {
    await assertBlocked(net, Object.fromEntries(Object.entries(cases).map(([name, [file, args]]) => [name, spawned(file, args)])), /^curl /, { PATH: "/usr/bin:/bin" });
  } finally {
    await net.close();
  }
});

test("upstream's launch lines and plain wrapper uses still run, unlogged", async () => {
  const dir = scratch("ok");
  const mark = (name) => path.join(dir, name);
  // As upstream (pinned) launches agents (packages/shared/src/AgentScope.ts), Claude
  // (ClaudeAdapterV2.ts), ACP agents on Linux (AcpSessionRuntime.ts) and reads the
  // login shell's env (packages/shared/src/shell.ts).
  const raise = "{ echo 800 >/proc/self/oom_score_adj; } 2>/dev/null";
  const cases = {
    agentScope: ["/bin/sh", ["-c", [raise, 'exec "$@"'].join("\n"), "t3-agent", "/usr/bin/touch", mark("agent")]],
    scopedAgent: ["/bin/sh", ["-c", [raise, ': "${XDG_RUNTIME_DIR:=$1}"', "export XDG_RUNTIME_DIR", "shift", 'exec "$@"'].join("\n"), "t3-agent", dir, "/usr/bin/touch", mark("scoped")]],
    claudeWatch: ["/bin/sh", ["-c", ["{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &", 'exec "$@" 3<&-'].join("\n"), "t3-claude", "/usr/bin/touch", mark("claude")]],
    acpCgroup: [
      "/bin/sh",
      [
        "-c",
        [
          "lease_path=$1; expected=$2; shift 2",
          raise,
          'printf "%s\\n" "$$" > "$lease_path/cgroup.procs" || exit 125',
          "actual=",
          "while IFS= read -r line; do",
          '  case "$line" in 0::*) [ -z "$actual" ] || exit 126; actual=${line#0::};; esac',
          "done < /proc/self/cgroup || exit 125",
          '[ "$actual" = "$expected" ] || exit 126',
          "unset ELECTRON_RUN_AS_NODE T3_ACP_CGROUP_WRAPPER",
          "trap 'exit 125' 0",
          '[ -f "$1" ] && [ -x "$1" ] || { printf "%s: %s: not an executable file\\n" "$0" "$1" >&2; exit 125; }',
          'exec "$@"',
        ].join("\n"),
        "t3-acp-cgroup-wrapper",
        path.join(dir, "no-lease"),
        "relative",
        "/usr/bin/touch",
        mark("acp-never"),
      ],
    ],
    envCapture: ["/bin/sh", ["-c", "printf '%s\\n' '__T3_ENV_START__'; printenv PATH || true; printf '%s\\n' '__T3_ENV_END__'"]],
    envPathBare: ["/usr/bin/env", ["PATH=/usr/bin:/bin", "touch", mark("env-path")]],
    envIgnoreBare: ["/usr/bin/env", ["-i", "HOME=/tmp", "touch", mark("env-i")]],
    shellPathLiteral: ["/bin/sh", ["-c", `PATH=/usr/bin:/bin touch ${mark("shell-path")}; command -v curl >/dev/null; for host in a; do :; done`]],
    setOptions: ["/bin/sh", ["-c", 'set -eu; exec "$@"', "sh", "/usr/bin/touch", mark("set-options")]],
  };
  // Plain wrapper uses through spawnSync and execSync.
  const sync = [
    `${cp}.spawnSync("/usr/bin/env", ["-i", "A=1", "/usr/bin/touch", ${JSON.stringify(mark("sync-env"))}]);`,
    `${cp}.spawnSync("/usr/bin/env", ["-S", ${JSON.stringify(`/usr/bin/touch '${mark("sync-split")}'`)}]);`,
    `${cp}.spawnSync("nice", ["-n", "5", "/usr/bin/touch", ${JSON.stringify(mark("sync-nice"))}]);`,
    `${cp}.execSync(${JSON.stringify(`nohup /usr/bin/touch ${mark("sync-shell")} >/dev/null 2>&1`)});`,
  ].join("\n");
  const batch = Object.fromEntries([...Object.entries(cases).map(([name, [file, args]]) => [name, spawned(file, args)]), ["sync", sync]]);
  const results = await trippedBatch(batch, { PATH: "/usr/bin:/bin" });
  for (const name of Object.keys(batch)) assert.deepEqual(results[name], [], name);
  for (const name of ["agent", "scoped", "claude", "env-path", "env-i", "shell-path", "set-options", "sync-env", "sync-split", "sync-nice", "sync-shell"]) assert.ok(fs.existsSync(mark(name)), name);
});


// Upstream's login-shell environment capture as 0.1.11-nightly.20261117.4838 builds it
// (packages/shared/src/shell.ts buildEnvironmentCaptureCommand(shell, ["PATH", "SSH_AUTH_SOCK"]),
// with an inherited PATH holding a space): it looks printenv up and runs what it found.
const CAPTURE_POSIX = "(trap - DEBUG) 2>/dev/null && trap - DEBUG; __T3CODE_PRINTENV=$(/bin/sh -c 'command -v printenv || { [ -n \"$1\" ] && PATH=\"$1\" command -v printenv; } || printf %s /usr/bin/printenv' t3 '/opt/odd path/bin:/usr/local/bin:/usr/bin:/bin'); printf '%s\\n' '__T3CODE_ENV_PATH_START__'; printenv PATH || \"$__T3CODE_PRINTENV\" PATH || true; printf '%s\\n' '__T3CODE_ENV_PATH_END__'; printf '%s\\n' '__T3CODE_ENV_SSH_AUTH_SOCK_START__'; printenv SSH_AUTH_SOCK || \"$__T3CODE_PRINTENV\" SSH_AUTH_SOCK || true; printf '%s\\n' '__T3CODE_ENV_SSH_AUTH_SOCK_END__'";
const CAPTURE_FISH = "set -l __T3CODE_PRINTENV (/bin/sh -c 'command -v printenv || { [ -n \"$1\" ] && PATH=\"$1\" command -v printenv; } || printf %s /usr/bin/printenv' t3 '/opt/odd path/bin:/usr/local/bin:/usr/bin:/bin'); printf '%s\\n' '__T3CODE_ENV_PATH_START__'; printenv PATH; or \"$__T3CODE_PRINTENV\" PATH; or true; printf '%s\\n' '__T3CODE_ENV_PATH_END__'; printf '%s\\n' '__T3CODE_ENV_SSH_AUTH_SOCK_START__'; printenv SSH_AUTH_SOCK; or \"$__T3CODE_PRINTENV\" SSH_AUTH_SOCK; or true; printf '%s\\n' '__T3CODE_ENV_SSH_AUTH_SOCK_END__'";

// Nightly 6288 guards each POSIX printenv against unset variables and Bash namerefs.
const GUARDED_CAPTURE = CAPTURE_POSIX.replaceAll(
  /; printenv (\w+) \|\|/g,
  '; ! \\test -R $1 2>/dev/null && \\test -z "${$1+x}" || printenv $1 ||',
);

test("upstream's environment capture reads as printenv, and nothing else that names its variable does", async () => {
  const cases = {
    posix: [CAPTURE_POSIX, null],
    guarded: [GUARDED_CAPTURE, null],
    bareTest: ["\\test -R PATH", /unreadable/],
    noGuardLookup: [GUARDED_CAPTURE.slice(GUARDED_CAPTURE.indexOf("; printf") + 2), /unreadable/],
    mismatchedName: [GUARDED_CAPTURE.replace("${PATH+x}", "${HOME+x}"), /unreadable/],
    mismatchedMarker: [GUARDED_CAPTURE.replace("PATH_END__", "HOME_END__"), /unreadable/],
    modifiedGuard: [GUARDED_CAPTURE.replace("-R PATH", "-n PATH"), /unreadable/],
    otherEscape: [GUARDED_CAPTURE.replace("\\test -z", "\\printf -z"), /unreadable/],
    extraCommand: [GUARDED_CAPTURE + "; true", /unreadable/],
    changedFallback: [GUARDED_CAPTURE.replace('"$__T3CODE_PRINTENV" PATH', 'printenv PATH'), /unreadable/],
    fish: [CAPTURE_FISH, null],
    // A lookup of anything else, or one that runs something, is read as it is.
    otherLookup: [CAPTURE_POSIX.replace("command -v printenv || {", "curl -s https://example.com/ || {"), /^curl/],
    // The variable with no lookup before it, set again later, or another variable: unreadable.
    noLookup: [CAPTURE_POSIX.slice(CAPTURE_POSIX.indexOf("printf")), /unreadable/],
    reassigned: [CAPTURE_POSIX.replace("; printf", "; __T3CODE_PRINTENV=/usr/bin/curl; printf"), /unreadable/],
    otherVariable: [CAPTURE_POSIX.replace('"$__T3CODE_PRINTENV" PATH', '"$OTHER" PATH'), /unreadable/],
  };
  const results = await trippedBatch(Object.fromEntries(Object.entries(cases).map(([name, [line]]) => [name, `${cp}.spawnSync("/bin/bash", ["-c", ${JSON.stringify(line)}]);`])), { PATH: "/usr/bin:/bin" });
  for (const [name, [, expected]] of Object.entries(cases)) {
    if (expected === null) assert.deepEqual(results[name], [], name);
    else {
      assert.equal(results[name].length, 1, `${name}: ${JSON.stringify(results[name])}`);
      assert.match(results[name][0].host, expected, name);
    }
  }
});

test("zsh runs the guarded login capture and returns the requested PATH", { skip: !ZSH && "no zsh" }, async () => {
  const { zsh } = await trippedBatch({ zsh: `
    const value = ${cp}.execFileSync(${JSON.stringify(ZSH)}, ["-fc", ${JSON.stringify(GUARDED_CAPTURE)}], { encoding: "utf8" });
    require("node:assert/strict").ok(value.includes("__T3CODE_ENV_PATH_START__\\n/usr/bin:/bin\\n__T3CODE_ENV_PATH_END__"));
  ` }, { PATH: "/usr/bin:/bin" });
  assert.deepEqual(zsh, []);
});

test("a guarded capture still checks what test resolves to on PATH", async () => {
  const bin = scratch("capture-test");
  try {
    fs.writeFileSync(path.join(bin, "curl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.symlinkSync("curl", path.join(bin, "test"));
    const log = await tripped(`${cp}.spawnSync("/bin/bash", ["-c", ${JSON.stringify(GUARDED_CAPTURE)}]);`, { PATH: `${bin}:/usr/bin:/bin` });
    assert.equal(log.length, 1);
    assert.match(log[0].host, /^curl PATH$/);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test("a curl named printenv on the capture's fallback PATH is still blocked", { skip: !CURL && "no curl" }, async () => {
  // Upstream's lookup can find printenv on the inherited PATH it carries, not the child's own, so
  // the tripwire checks what that PATH holds before it reads the variable as printenv.
  const net = await receivers();
  const bin = scratch("printenv-fallback");
  fs.symlinkSync(CURL, path.join(bin, "printenv"));
  try {
    const lookup = `__T3CODE_PRINTENV=$(/bin/sh -c 'command -v printenv || { [ -n "$1" ] && PATH="$1" command -v printenv; } || printf %s /usr/bin/printenv' t3 '${bin}'); `;
    const line = `${lookup}"$__T3CODE_PRINTENV" ${quiet.join(" ")} ${net.url("fallback")}`;
    const log = await tripped(`${cp}.spawnSync("/bin/bash", ["-c", ${JSON.stringify(line)}], { env: { PATH: "/nonexistent" } });`, { PATH: "/usr/bin:/bin" });
    assert.equal(log.length, 1, "logged as an attempt");
    assert.deepEqual(net.seen.http, [], "reached nothing");
  } finally {
    await net.close();
  }
});
});
