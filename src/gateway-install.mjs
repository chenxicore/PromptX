import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { editProvider } from "./codex-settings.mjs";
import { parse } from "smol-toml";
import { defaultConfigPath, defaultAuditPath } from "./config.mjs";
import { clientEnabled, clientPreferences } from "./client-switches.mjs";

export function gatewayStatePath() { return path.join(path.dirname(defaultConfigPath()), "gateway.json"); }
export function readGatewayState(file = gatewayStatePath()) { return JSON.parse(fs.readFileSync(file, "utf8")); }

function atomicWrite(file, content) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, content, { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
function save(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return;
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.promptx-backup-${Date.now()}`);
  atomicWrite(file, content);
}
function validUpstream(value, port) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && Number(url.port) === port)) throw new Error("Unsupported or recursive upstream endpoint");
  return value;
}
function invocation() {
  const nodeRuntime = /^node(?:\.exe)?$/i.test(path.basename(process.execPath));
  return { executable: process.execPath, args: nodeRuntime && process.argv[1] ? [path.resolve(process.argv[1])] : [] };
}

export function planGateway(options = {}) {
  const root = options.home || os.homedir();
  const file = options.statePath || gatewayStatePath();
  const previous = fs.existsSync(file) ? readGatewayState(file) : undefined;
  const state = previous || {
    version: "0.5.28", instance: randomUUID(), token: randomBytes(24).toString("hex"), port: options.port || 18789,
    enabled: false, optimizer: { mode: "client" }, auditPath: options.auditPath || defaultAuditPath(), cachePath: path.join(path.dirname(file), "replacements.json"), routes: {}, clients: {}, ...invocation()
  };
  state.enabled = options.enabled ?? state.enabled ?? true;
  state.clientEnabled = clientPreferences(state);
  state.pendingEnable = [];
  state.stopped = false;
  state.optimizer ||= { mode: "client" };
  Object.assign(state, invocation(), { version: "0.5.28" });
  const codexFile = path.join(options.codexHome || process.env.CODEX_HOME || path.join(root, ".codex"), "config.toml");
  const claudeFile = path.join(options.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(root, ".claude"), "settings.json");
  const edits = [];
  const unsupported = [];
  if (fs.existsSync(codexFile)) {
    const text = fs.readFileSync(codexFile, "utf8");
    const parsed = parse(text);
    const providerName = parsed.model_provider || "openai";
    const provider = parsed.model_providers?.[providerName];
    if (!provider?.base_url || provider.aws) unsupported.push({ client: "codex", reason: "An explicit OpenAI-compatible base_url without signed-body authentication is required" });
    else {
      const local = `http://127.0.0.1:${state.port}/${state.token}/codex`;
      const upstream = provider.base_url === local ? state.routes.codex?.upstream : validUpstream(provider.base_url, state.port);
      if (!upstream) throw new Error("Original Codex endpoint was not recorded");
      const section = /^[A-Za-z0-9_-]+$/.test(providerName) ? `model_providers.${providerName}` : `model_providers.${JSON.stringify(providerName)}`;
      const old = state.clients.codex;
      state.routes.codex = { upstream };
      state.clients.codex = { file: codexFile, providerName, section, originalBase: upstream, originalWebsockets: provider.base_url === local && old ? old.originalWebsockets : (provider.supports_websockets ?? null), localBase: local };
      const active = clientEnabled(state, "codex");
      if (active || provider.base_url === local) {
        edits.push({ file: codexFile, original: text, content: editProvider(text, state.clients.codex, active) });
      }
    }
  }
  if (fs.existsSync(claudeFile)) {
    const original = fs.readFileSync(claudeFile, "utf8");
    const settings = JSON.parse(original.replace(/^\uFEFF/, ""));
    const configured = settings.env?.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL;
    if (!configured) unsupported.push({ client: "claude", reason: "An explicit ANTHROPIC_BASE_URL is required for automatic gateway installation" });
    else {
      const local = `http://127.0.0.1:${state.port}/${state.token}/claude`;
      const upstream = configured === local ? state.routes.claude?.upstream : validUpstream(configured, state.port);
      if (!upstream) throw new Error("Original Claude endpoint was not recorded");
      state.routes.claude = { upstream };
      state.clients.claude = { file: claudeFile, originalBase: upstream, localBase: local, originallyInSettings: state.clients.claude?.originallyInSettings ?? Boolean(settings.env?.ANTHROPIC_BASE_URL) };
      const active = clientEnabled(state, "claude");
      if (active || state.clients.claude.originallyInSettings) {
        settings.env ||= {};
        settings.env.ANTHROPIC_BASE_URL = active ? local : upstream;
      } else if (settings.env) delete settings.env.ANTHROPIC_BASE_URL;
      if (active || configured === local) edits.push({ file: claudeFile, original, content: JSON.stringify(settings, null, 2) + "\n" });
    }
  }
  return { file, state, edits, unsupported };
}

export async function gatewayHealth(state, close = false) {
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/healthz`, {
      signal: AbortSignal.timeout(1000), redirect: "error", headers: close ? { connection: "close" } : {}
    });
    const body = await response.json();
    return body.instance === state.instance && ["replace_input", "disabled"].includes(body.mode) ? body : undefined;
  } catch { return undefined; }
}

export async function startGateway(file = gatewayStatePath()) {
  const state = readGatewayState(file);
  if (await gatewayHealth(state)) return { running: true, port: state.port };
  await new Promise((resolve, reject) => {
    const check = net.createServer(); check.once("error", reject); check.listen(state.port, "127.0.0.1", () => check.close(resolve));
  });
  const logFile = path.join(path.dirname(file), "gateway-process.log");
  const output = fs.openSync(logFile, "a");
  try {
    const child = spawn(state.executable, [...state.args, "gateway", "--state", file], { detached: true, windowsHide: true, stdio: ["ignore", output, output] });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  } finally { fs.closeSync(output); }
  for (let count = 0; count < 30; count++) {
    if (await gatewayHealth(state)) return { running: true, port: state.port };
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error("Gateway did not become ready; client settings have not been redirected");
}

export async function stopGateway(file = gatewayStatePath()) {
  if (!fs.existsSync(file)) return { running: false };
  const state = readGatewayState(file);
  if (!await gatewayHealth(state)) {
    applyGatewayEnabled(state, false, { stateFile: file });
    if (state.pendingRestore.length) {
      await startGateway(file);
      throw new Error("client_restore_pending");
    }
    state.stopped = true;
    saveGatewayState(file, state);
    return { running: false, enabled: false, clientsRestored: true };
  }
  const response = await fetch(`http://127.0.0.1:${state.port}/${state.token}/control/stop`, { method: "POST", signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error((await response.json()).error || "gateway_stop_failed");
  for (let count = 0; count < 30; count++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (!await gatewayHealth(state)) return { running: false, enabled: false, clientsRestored: true };
  }
  throw new Error("Gateway did not stop");
}

export async function restoreAfterGatewayExit(file, instance, restart = false) {
  let state = readGatewayState(file);
  if (state.instance !== instance || state.stopped || await gatewayHealth(state)) return;
  state = readGatewayState(file);
  if (state.instance !== instance || state.stopped) return;
  applyGatewayEnabled(state, false, { stateFile: file });
  if (restart) await startGateway(file);
}

export async function watchGateway(file, instance, pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid_gateway_pid");
  for (;;) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") break; throw error; }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  await restoreAfterGatewayExit(file, instance, true);
}

export function retryClientRestore(state, stateFile) {
  if (state.stopped || !state.pendingRestore?.length) return;
  const pending = state.pendingRestore.filter(name => {
    if (clientEnabled(state, name) || !state.clients?.[name]) return false;
    try {
      commitClientEdits(planClientRouting({ clients: { [name]: state.clients[name] } }, false));
      return false;
    } catch { return true; }
  });
  if (pending.join() === state.pendingRestore.join()) return;
  saveGatewayState(stateFile, { ...state, pendingRestore: pending });
  state.pendingRestore = pending;
}

function planClientRouting(state, enabled) {
  const edits = [];
  for (const [name, client] of Object.entries(state.clients || {})) {
    if (!fs.existsSync(client.file)) {
      if (enabled) throw new Error(name + "_config_missing");
      continue;
    }
    const original = fs.readFileSync(client.file, "utf8");
    if (name === "codex") {
      const config = parse(original);
      const current = config.model_providers?.[client.providerName]?.base_url;
      if (!enabled && current !== client.localBase) continue;
      if (enabled && ![client.localBase, client.originalBase].includes(current)) throw new Error("codex_endpoint_changed_manually");
      const content = editProvider(original, client, enabled);
      edits.push({ file: client.file, original, content });
    } else {
      const settings = JSON.parse(original.replace(/^\uFEFF/, ""));
      const current = settings.env?.ANTHROPIC_BASE_URL;
      if (!enabled && current !== client.localBase) continue;
      const inherited = !client.originallyInSettings && !current;
      if (enabled && !inherited && ![client.localBase, client.originalBase].includes(current)) throw new Error("claude_endpoint_changed_manually");
      settings.env ||= {};
      if (enabled) settings.env.ANTHROPIC_BASE_URL = client.localBase;
      else if (client.originallyInSettings) settings.env.ANTHROPIC_BASE_URL = client.originalBase;
      else delete settings.env.ANTHROPIC_BASE_URL;
      edits.push({ file: client.file, original, content: JSON.stringify(settings, null, 2) + "\n" });
    }
  }
  return edits;
}

function commitClientEdits(edits, persist = () => {}) {
  const written = [];
  try {
    for (const edit of edits) {
      if (edit.original === edit.content) continue;
      if (fs.readFileSync(edit.file, "utf8") !== edit.original) throw new Error("client_config_changed_during_update");
      save(edit.file, edit.content);
      written.push(edit);
    }
    persist();
  } catch (error) {
    const rollbackErrors = [];
    for (const edit of written.reverse()) {
      try {
        if (fs.readFileSync(edit.file, "utf8") !== edit.content) throw new Error("client_config_changed_during_rollback");
        atomicWrite(edit.file, edit.original);
      } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    if (rollbackErrors.length) throw new Error("client_config_rollback_failed", { cause: error });
    throw error;
  }
}

export async function resumeGateway(file = gatewayStatePath()) {
  const state = readGatewayState(file);
  await startGateway(file);
  const response = await fetch("http://127.0.0.1:" + state.port + "/" + state.token + "/control/settings", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }), signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) throw new Error((await response.json()).error || "gateway_enable_failed");
  return { running: true, enabled: true, port: state.port };
}

function installStartup(state, file) {
  if (process.platform !== "win32") return false;
  const parameters = file === gatewayStatePath() ? [] : ["--state", file];
  const command = [state.executable, ...state.args, "gateway", ...parameters].map(value => '"' + value + '"').join(" ");
  if (command.length > 260) return false;
  const result = spawnSync("reg.exe", ["ADD", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "PromptXGateway", "/t", "REG_SZ", "/d", command, "/f"], { windowsHide: true, stdio: "pipe" });
  if (result.status !== 0) throw new Error("Cannot register per-user gateway startup");
  return true;
}

export function saveGatewayState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(state, null, 2) + "\n");
}

export function applyGatewayEnabled(state, enabled, { stateFile, optimizer = state.optimizer, clientEnabled: patch } = {}) {
  const next = { ...state, enabled, optimizer, clientEnabled: clientPreferences(state, patch),
    pendingRestore: [], pendingEnable: [], stopped: false };
  const written = [];
  try {
    for (const [name, client] of Object.entries(state.clients || {})) {
      if (enabled === state.enabled && patch && !Object.hasOwn(patch, name)) {
        if (state.pendingRestore?.includes(name)) next.pendingRestore.push(name);
        if (state.pendingEnable?.includes(name)) next.pendingEnable.push(name);
        continue;
      }
      const active = clientEnabled(next, name);
      if (enabled && active === clientEnabled(state, name) && !state.pendingRestore?.includes(name)) continue;
      try {
        const edits = planClientRouting({ clients: { [name]: client } }, active);
        commitClientEdits(edits);
        written.push(...edits.filter(edit => edit.original !== edit.content));
      } catch {
        // Keep other clients usable even if one config is locked or malformed.
        (active ? next.pendingEnable : next.pendingRestore).push(name);
      }
    }
    if (stateFile) saveGatewayState(stateFile, next);
  } catch (error) {
    for (const edit of written.reverse()) {
      if (fs.readFileSync(edit.file, "utf8") === edit.content) atomicWrite(edit.file, edit.original);
    }
    throw error;
  }
  Object.assign(state, next);
}

export async function installGateway(options = {}) {
  const previousState = fs.existsSync(options.statePath || gatewayStatePath()) ? readGatewayState(options.statePath || gatewayStatePath()) : undefined;
  const enabled = options.enabled ?? previousState?.enabled ?? false;
  let plan = planGateway({ ...options, enabled });
  const oldState = fs.existsSync(plan.file) ? fs.readFileSync(plan.file, "utf8") : undefined;
  if (await gatewayHealth(plan.state)) {
    await stopGateway(plan.file);
    plan = planGateway({ ...options, enabled });
  }
  plan.state.stopped = false;
  plan.state.pendingRestore = [];
  save(plan.file, JSON.stringify(plan.state, null, 2) + "\n");
  const applied = [];
  try {
    await startGateway(plan.file);
    for (const edit of plan.edits) {
      const original = fs.readFileSync(edit.file, "utf8");
      if (original !== edit.original) throw new Error("client_config_changed_during_update");
      save(edit.file, edit.content); applied.push({ file: edit.file, original });
    }
    const startup = options.startup === false ? false : installStartup(plan.state, plan.file);
    return { installed: true, port: plan.state.port, delivery: "replace_input", strict: true, clients: Object.keys(plan.state.routes), startup, unsupported: plan.unsupported };
  } catch (error) {
    for (const edit of applied.reverse()) fs.writeFileSync(edit.file, edit.original);
    await stopGateway(plan.file).catch(() => {});
    if (oldState !== undefined) {
      fs.writeFileSync(plan.file, oldState);
      await startGateway(plan.file).catch(() => {});
    } else fs.rmSync(plan.file, { force: true });
    throw error;
  }
}

export async function uninstallGateway(file = gatewayStatePath()) {
  if (!fs.existsSync(file)) return { installed: false };
  await stopGateway(file);
  if (process.platform === "win32") spawnSync("reg.exe", ["DELETE", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "PromptXGateway", "/f"], { windowsHide: true, stdio: "pipe" });
  return { installed: false, restored: true };
}
