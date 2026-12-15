import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLIENT_NAMES = ["codex", "claude", "pi"];

export function clientPreferences(state, changes = {}) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes) ||
      Object.entries(changes).some(([key, value]) => !CLIENT_NAMES.includes(key) || typeof value !== "boolean")) {
    throw new Error("invalid_client_switch");
  }
  // Before per-client switches existed, all configured clients followed the master.
  return Object.fromEntries(CLIENT_NAMES.map(name => [name, changes[name] ?? (state.clientEnabled?.[name] !== false)]));
}

export function clientEnabled(state, name) {
  return !state.stopped && state.enabled !== false && state.clientEnabled?.[name] !== false &&
    !state.pendingEnable?.includes(name);
}

export function piDetected(root = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent")) {
  // Setup preinstalls an extension and skills even on machines without Pi.
  const extension = path.join(root, "extensions", "promptx-auto.ts");
  if (!fs.existsSync(extension)) return false;
  if (["settings.json", "models.json", "sessions", "auth.json"].some(entry => fs.existsSync(path.join(root, entry)))) return true;
  const names = process.platform === "win32" ? ["pi.exe", "pi.cmd", "pi.ps1"] : ["pi"];
  return (process.env.PATH || "").split(path.delimiter).filter(Boolean)
    .some(dir => names.some(name => fs.existsSync(path.join(dir, name))));
}
