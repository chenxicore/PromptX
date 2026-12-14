import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function homeConfigDir() {
  const base = process.platform === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
  return path.join(base || os.homedir(), "promptx");
}

function loadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

export function defaultConfigPath() {
  return path.join(homeConfigDir(), "config.json");
}

export function defaultAuditPath() {
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : (process.env.XDG_STATE_HOME || os.homedir());
  return path.join(base || os.homedir(), "promptx", "audit.jsonl");
}

export function getConfig(overrides = {}) {
  const cwdConfig = loadJson(path.join(process.cwd(), ".promptxrc.json"));
  const userConfig = loadJson(defaultConfigPath());
  const envConfig = {
    backend: process.env.PROMPTX_BACKEND,
    modelUrl: process.env.PROMPTX_MODEL_URL,
    modelName: process.env.PROMPTX_MODEL_NAME,
    modelApiKey: process.env.PROMPTX_MODEL_API_KEY,
    mode: process.env.PROMPTX_MODE,
    auditPath: process.env.PROMPTX_AUDIT_PATH,
    maxAddedTokens: process.env.PROMPTX_MAX_ADDED_TOKENS,
    allowClarification: process.env.PROMPTX_ALLOW_CLARIFICATION,
    automaticBackend: process.env.PROMPTX_AUTO_BACKEND,
    rewriteTimeoutMs: process.env.PROMPTX_REWRITE_TIMEOUT_MS
  };
  const definedOverrides = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  const merged = { ...userConfig, ...cwdConfig, ...Object.fromEntries(Object.entries(envConfig).filter(([, v]) => v !== undefined)), ...definedOverrides };
  return {
    backend: merged.backend || "local",
    modelUrl: merged.modelUrl || "",
    modelName: merged.modelName || "",
    modelApiKey: merged.modelApiKey || "",
    mode: merged.mode || "auto_safe",
    maxAddedTokens: Number(merged.maxAddedTokens || 300),
    allowClarification: merged.allowClarification !== false && merged.allowClarification !== "false",
    auditPath: merged.auditPath || defaultAuditPath(),
    plugins: Array.isArray(merged.plugins) ? merged.plugins : [],
    automaticBackend: merged.automaticBackend || "client",
    rewriteTimeoutMs: Math.max(1000, Math.min(60000, Number(merged.rewriteTimeoutMs) || 40000))
  };
}

export function writeDefaultConfig(overrides = {}) {
  const file = defaultConfigPath();
  if (fs.existsSync(file) && Object.keys(overrides).length === 0) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    backend: "local",
    modelUrl: "",
    modelName: "",
    modelApiKey: "",
    mode: "auto_safe",
    maxAddedTokens: 300,
    allowClarification: true,
    automaticBackend: "client",
    rewriteTimeoutMs: 40000,
    auditPath: defaultAuditPath(),
    plugins: [],
    ...overrides
  }, null, 2) + "\n");
  return file;
}
