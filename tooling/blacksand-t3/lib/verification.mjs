// Gate results describe observations only. No result from a previous run authorizes a build.
const BUILD_GATES = ["strip", "sourceHosts", "dependencies", "typecheck", "finalHosts", "package"];
const GATES = [...BUILD_GATES, "endpoints", "network", "screens"];

export function verification(gates = {}) {
  return Object.fromEntries(GATES.map((gate) => [gate,
    ["passed", "failed", "skipped"].includes(gates[gate]) ? gates[gate] : "not_run",
  ]));
}

export function buildGates(failed = null) {
  const gates = verification();
  for (const gate of BUILD_GATES) {
    gates[gate] = gate === failed ? "failed" : "passed";
    if (gate === failed) break;
  }
  return gates;
}

export function typecheckGates() {
  return { ...buildGates(), package: "not_run" };
}

// Do not carry command arguments, URLs, query strings, paths or environment values into diagnostics.
function observation(attempt) {
  const { kind, host, port } = attempt ?? {};
  if (kind === "exec") {
    const [, program, unreadable] = /^([a-zA-Z0-9._+-]{1,48})( \(unreadable\))?(?: |$)/.exec(String(host)) ?? [];
    return { kind: unreadable ? "unreadable_exec" : "blocked_client", target: program ?? "unknown" };
  }
  return {
    kind: ["connect", "dns", "udp"].includes(kind) ? kind : "unknown",
    target: typeof host === "string" && /^[a-zA-Z0-9._:[\]-]{1,255}$/.test(host) ? host : "redacted",
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
  };
}

export function networkFailure(check) {
  const events = new Map();
  let reasonClass = null;
  for (const attempt of check?.attempts ?? []) {
    const event = observation(attempt);
    if (event.kind === "unreadable_exec") reasonClass ??= "tripwire_unreadable_exec";
    else if (event.kind === "blocked_client") {
      if (reasonClass !== "tripwire_egress") reasonClass = "tripwire_client";
    } else reasonClass = "tripwire_egress";
    events.set(JSON.stringify(event), event);
  }
  if (!reasonClass && check?.completed === true && check.screens !== "failed" && !check.failure) return null;
  const findings = [...events.values()];
  const labels = {
    unreadable_exec: "unreadable command",
    blocked_client: "blocked network client",
    unknown: "unrecognized tripwire event",
  };
  const details = findings.slice(0, 12).map(({ kind, target, port }) =>
    target + (port ? ":" + port : "") + " (" + (labels[kind] ?? kind) + ")",
  );
  const headline = {
    tripwire_unreadable_exec: "The tripwire could not parse a command. Review the launch code before changing the parser",
    tripwire_client: "The tripwire blocked a network client before execution",
    tripwire_egress: "The tripwire recorded an outbound attempt or unknown event",
  }[reasonClass];
  // Server stderr and browser exceptions can contain pairing URLs or user data.
  const problem = check?.screens === "failed" ? "browser coverage failed" :
    check?.failure ? "server, CSP or observation failure" : "it didn't finish";
  const message = reasonClass ? headline + ": " + details.join(", ") :
    "the network check couldn't run: " + problem;
  return Object.assign(new Error(message + ". Nothing was installed."), {
    needs: "maintainer", reasonClass: reasonClass ?? "network_check_incomplete",
    diagnostics: findings.slice(0, 30), screens: check?.screens, completed: check?.completed === true,
  });
}
