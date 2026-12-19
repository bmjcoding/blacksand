// Scanner metadata may escalate a finding, but never authorize an exception.
const notices = new Set(["MODERATE", "MEDIUM", "LOW", "NEGLIGIBLE"]);

export function severityOf(id, level, cwes = []) {
  if (id.startsWith("MAL-") || cwes.includes("CWE-506")) return "MALWARE";
  const severity = String(level).toUpperCase();
  return notices.has(severity) || ["HIGH", "CRITICAL", "MALWARE"].includes(severity) ? severity : "UNKNOWN";
}

export function repairable(severity) {
  return ["HIGH", "CRITICAL", "MODERATE", "MEDIUM"].includes(severity);
}

export function blocks(severity, reviewed = false) {
  return !notices.has(severity) && !(reviewed && ["HIGH", "CRITICAL"].includes(severity));
}
