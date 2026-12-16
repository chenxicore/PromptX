#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfig } from "../src/config.mjs";
import { normalizeInput, optimize, validateOptimization } from "../src/core.mjs";
import { startServer } from "../src/server.mjs";
import { startMcp } from "../src/mcp.mjs";
import { installIntegrations, uninstallSkills } from "../src/integrations.mjs";
import { writeAudit } from "../src/audit.mjs";
import { handleSubmission } from "../src/hook-service.mjs";
import { installAutomatic, autoStatus, uninstallAutomatic, upgradePiExtension } from "../src/auto-install.mjs";
import { piRewriteReasoning } from "../src/rewrite-reasoning.mjs";
import { prepareRewrite, acceptRewrite, originalFallback } from "../src/rewrite-policy.mjs";
import { BLOCK_MESSAGE, correctionRequest, MAX_CALLS, rewriteGatewayInput } from "../src/gateway-rewrite.mjs";
import { rewriteWithClient } from "../src/rewrite-service.mjs";
import { installGateway, uninstallGateway, startGateway, stopGateway, resumeGateway, restoreAfterGatewayExit, watchGateway, gatewayHealth, readGatewayState, gatewayStatePath } from "../src/gateway-install.mjs";
import { GATEWAY_VERSION, runGateway } from "../src/gateway-server.mjs";
import { upgradeGateway } from "../src/gateway-upgrade.mjs";
import { spawn } from "node:child_process";
import { callClientModel } from "../src/client-model.mjs";
import { optimizerDescriptor } from "../src/model-settings.mjs";
import { clientEnabled } from "../src/client-switches.mjs";
import { claudeEvent } from "../src/submission-events.mjs";
import { diagnoseClients } from "../src/client-diagnostics.mjs";
import { installClaudeEvent } from "../src/auto-install.mjs";
import { cleanedPrompt, editableText } from "../src/request-replacement.mjs";

const args = process.argv.slice(2);
const command = args[0] || "help";
if (process.platform === "darwin" && path.basename(process.argv[1] || "") === "promptx.cjs") {
  process.umask(0o077);
  const support = path.join(os.homedir(), "Library", "Application Support");
  process.env.XDG_CONFIG_HOME = support;
  process.env.XDG_STATE_HOME = support;
}

function flag(name, fallback = undefined) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

async function inputValue() {
  const prompt = flag("--prompt");
  const file = flag("--file");
  if (prompt !== undefined) return normalizeInput(prompt);
  if (file) {
    const content = fs.readFileSync(file, "utf8");
    try { return normalizeInput(JSON.parse(content)); } catch { return normalizeInput(content); }
  }
  if (process.stdin.isTTY) return normalizeInput("");
  const raw = await new Promise((resolve, reject) => { let s = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (x) => s += x); process.stdin.on("end", () => resolve(s)); process.stdin.on("error", reject); });
  try { return normalizeInput(JSON.parse(raw)); } catch { return normalizeInput(raw); }
}

function print(value) {
  if (args.includes("--text")) process.stdout.write(String(value.optimized_prompt ?? value) + "\n");
  else process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function finishPiRewrite(config, input, result) {
  writeAudit(config, { type: "automatic_submission", client: "pi", delivery: result.fallback ? "blocked" : "replace_input",
    original_prompt: input.user_prompt, optimized_prompt: result.optimized_prompt, result });
  return print(result.fallback ? { fallback: true, message: BLOCK_MESSAGE } : result);
}

async function main() {
  if (process.platform === "darwin" && command === "mac-desktop") {
    const { desktop } = await import("../macos/desktop.mjs");
    return print(await desktop(await inputValue()));
  }
  if (command === "diagnose") return print(await diagnoseClients({ since: Number(flag("--since")) }));
  if (command === "submission-event") {
    try {
      const input = await inputValue();
      const state = readGatewayState();
      const event = claudeEvent(input) || (input?.hook_event_name === "UserPromptSubmit" && !input.prompt_id &&
        typeof input.prompt === "string" && input.prompt.trim() ? { missingPromptId: true } : null);
      if (event && clientEnabled(state, "claude")) {
        await fetch("http://127.0.0.1:" + state.port + "/" + state.token + "/control/submission", {
          method: "POST", body: JSON.stringify(event), redirect: "error", signal: AbortSignal.timeout(1200)
        });
      }
    } catch { /* Unavailable signal: never interrupt the client. */ }
    return print({});
  }
  if (command === "upgrade-clients") return print({ pi: upgradePiExtension(), claude: installClaudeEvent() });
  if (command === "--version" || command === "version") return console.log("0.5.28");
  if (command === "help") return console.log(`PromptX 0.5.28\n\nCommands:\n  promptx optimize [--prompt TEXT|--file FILE] [--text]\n  promptx validate --prompt TEXT\n  promptx audit --tail N\n  promptx serve --port PORT\n  promptx mcp\n  promptx init\n  promptx ui (native Windows settings app)\n  promptx auto-install\n  promptx auto-status\n  promptx diagnose\n  promptx auto-uninstall\n  promptx gateway --state FILE\n  promptx gateway-start (enable replacement and start)\n  promptx gateway-stop (restore direct client endpoints)\n  promptx gateway-status\n  promptx hook --client codex|claude (legacy)\n  promptx rewrite --client codex|claude [--file JSON]\n`);
  if (command === "init" || command === "auto-install") {
    const gateway = await installGateway();
    const automatic = installAutomatic();
    if (command === "init") return console.log(JSON.stringify({ ...installIntegrations(), gateway, automatic }, null, 2));
    return print({ gateway, clients: automatic });
  }
  if (command === "auto-status") {
    let gateway;
    try { const state = readGatewayState(); gateway = await gatewayHealth(state) || { running: false, port: state.port, strict: true }; }
    catch { gateway = { running: false }; }
    return print({ gateway, clients: autoStatus() });
  }
  if (command === "auto-uninstall") {
    const gateway = await uninstallGateway();
    const clients = uninstallAutomatic();
    if (args.includes("--desktop")) uninstallSkills();
    return print({ gateway, clients });
  }
  if (command === "gateway") {
    const stateFile = flag("--state", gatewayStatePath());
    const state = readGatewayState(stateFile);
    try { return await runGateway(state, stateFile); }
    catch (error) {
      await restoreAfterGatewayExit(stateFile, state.instance);
      throw error;
    }
  }
  if (command === "gateway-watch") return watchGateway(flag("--state"), flag("--instance"), Number(flag("--pid")));
  if (command === "gateway-open-settings") return print(await startGateway());
  if (command === "gateway-upgrade") return print(await upgradeGateway(GATEWAY_VERSION));
  if (command === "upgrade-pi") return print({ updated: upgradePiExtension() });
  if (command === "ui") {
    const candidates = [
      path.join(path.dirname(process.execPath), "PromptX-Settings.exe"),
      path.resolve(path.dirname(process.argv[1] || process.execPath), "../dist/PromptX-Settings.exe"),
      path.join(process.env.LOCALAPPDATA || "", "PromptX", "PromptX-Settings.exe")
    ];
    const settingsApp = candidates.find(file => fs.existsSync(file));
    if (!settingsApp) throw new Error("PromptX-Settings.exe is missing; reinstall the desktop package");
    const child = spawn(settingsApp, [], { detached: true, windowsHide: false, stdio: "ignore" });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    console.log("PromptX desktop settings opened.");
    return;
  }
  if (command === "is-enabled") {
    let enabled = false;
    let optimizerMode = "client";
    try {
      const state = readGatewayState();
      enabled = state.enabled === true && clientEnabled(state, "pi") && ["client", "custom"].includes(state.optimizer?.mode);
      optimizerMode = state.optimizer?.mode || "client";
    } catch { /* pi passes input through when settings are unavailable. */ }
    return print({ enabled, optimizerMode });
  }
  if (command === "rewrite-custom") {
    const config = getConfig();
    const input = await inputValue();
    const state = readGatewayState();
    if (state.optimizer?.mode !== "custom") throw new Error("custom_optimizer_not_configured");
    const descriptor = optimizerDescriptor(state, undefined);
    let result;
    try {
      result = await rewriteGatewayInput(input, descriptor, { callModel: callClientModel, timeoutMs: state.rewriteTimeoutMs || 40000 });
      result.context = { source: "pi_session", message_count: result.context?.message_count ?? 0 };
    } catch (error) {
      result = originalFallback(input, error.code || "client_model_request_failed", { model: descriptor.model, model_source: descriptor.source, diagnostics: error.diagnostics });
    }
    return finishPiRewrite(config, input, result);
  }
  if (command === "gateway-start") return print(await resumeGateway());
  if (command === "gateway-stop") return print(await stopGateway());
  if (command === "gateway-status") {
    const state = readGatewayState();
    return print(await gatewayHealth(state) || { running: false, port: state.port, strict: true });
  }
  const config = getConfig({ mode: flag("--mode") || undefined });
  if (command === "hook") return print(await handleSubmission(await inputValue(), config, flag("--client", "unknown")));
  if (command === "prepare") {
    const input = await inputValue();
    if (input.client === "pi") {
      const raw = input.user_prompt;
      input.user_prompt = cleanedPrompt(raw, "pi");
      if (!input.user_prompt) return print({ skip: true });
      input.messages = (input.messages || []).map(m => ({ ...m, content: cleanedPrompt(m.content, "pi") }));
      return print({ ...prepareRewrite(input), spans: editableText(raw, "pi").spans, rewriteOptions: piRewriteReasoning(input) });
    }
    const prepared = prepareRewrite(input);
    return print(prepared);
  }
  if (command === "accept") {
    const input = await inputValue();
    const meta = { model: input.model, model_source: "pi_runtime", attempts: input.attempts || 1, diagnostics: { attempts: input.timings || [] },
      context: { source: "pi_session", message_count: input.messages?.length || 0 } };
    const result = /^(?:client_model_(?:timeout|request_failed|http_\d{3})|client_response_empty)$/.test(input.rewrite_failure)
      ? originalFallback(input, input.rewrite_failure, meta)
      : acceptRewrite(input, input.raw_rewrite, meta);
    if (meta.diagnostics.attempts.length) meta.diagnostics.attempts.at(-1).flags = result.validation.flags;
    if (result.fallback && input.retry_allowed === true && meta.attempts < MAX_CALLS) {
      const retry = correctionRequest(prepareRewrite(input), result.validation, {
        calls: meta.attempts, requiredHistory: input.requiredHistory
      });
      return print({ retrySystem: retry.system, retryUser: retry.user, requiredHistory: retry.requiredHistory, flags: result.validation.flags });
    }
    return finishPiRewrite(config, input, result);
  }
  if (command === "serve") return startServer(config, Number(flag("--port", process.env.PORT || 8787)), flag("--host", "127.0.0.1"));
  if (command === "mcp") return startMcp(config);
  if (command === "audit") {
    const file = config.auditPath;
    if (!fs.existsSync(file)) return console.log(`No audit entries yet. Audit path: ${file}`);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const tail = Number(flag("--tail", 20));
    console.log(`Audit path: ${file}`);
    for (const line of lines.slice(-tail)) console.log(line);
    return;
  }
  if (command === "optimize" || command === "rewrite") {
    const input = await inputValue();
    const client = flag("--client") || input.client;
    const result = command === "rewrite" || flag("--client")
      ? await rewriteWithClient({ ...input, client }, config)
      : await optimize(input, config);
    writeAudit(config, { type: "optimize", client: input.client || "cli", request_id: input.request_id, original_prompt: input.user_prompt, optimized_prompt: result.optimized_prompt, result });
    return print(result);
  }
  if (command === "validate") {
    const input = await inputValue();
    const optimized = flag("--optimized") || input.optimized_prompt || input.prompt || "";
    return print(validateOptimization(input.user_prompt, { optimized_prompt: optimized }, config));
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => { console.error(`[promptx] ${error.message}`); process.exitCode = command === "hook" ? 2 : 1; });
