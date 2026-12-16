import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { callClientModel } from "./client-model.mjs";
import { prepareRewrite, acceptRewrite } from "./rewrite-policy.mjs";
import { describeGatewayBlock, rewriteGatewayInput } from "./gateway-rewrite.mjs";
import { digest, ReplacementStore, replaceModelRequest } from "./request-replacement.mjs";
import { writeAudit } from "./audit.mjs";
import { refreshHistory } from "./recent-history.mjs";
import { CONTROL_PANEL_HTML } from "./control-panel.mjs";
import { optimizerDescriptor, publicOptimizerSettings, updateOptimizerSettings } from "./model-settings.mjs";
import { applyGatewayEnabled, retryClientRestore, saveGatewayState } from "./gateway-install.mjs";
import { clientEnabled, clientPreferences, piDetected } from "./client-switches.mjs";
import { SubmissionEvents, submissionContext } from "./submission-events.mjs";

const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
export const GATEWAY_VERSION = "0.5.27";
function cleanHeaders(headers, changed = false) {
  const connectionTokens = String(headers.connection || "").toLowerCase().split(",").map(token => token.trim());
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !HOP_HEADERS.has(key.toLowerCase()) && !connectionTokens.includes(key.toLowerCase()) &&
    !(changed && ["content-length", "content-encoding", "content-md5", "digest"].includes(key.toLowerCase()))));
}
function send(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
async function bodyBytes(request) {
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16000000) { const error = new Error(); error.code = "request_too_large"; throw error; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function decodeBody(buffer, encoding) {
  const options = { maxOutputLength: 16000000 };
  if (!encoding || encoding === "identity") return buffer;
  if (encoding === "gzip") return zlib.gunzipSync(buffer, options);
  if (encoding === "deflate") return zlib.inflateSync(buffer, options);
  if (encoding === "zstd" && zlib.zstdDecompressSync) return zlib.zstdDecompressSync(buffer, options);
  const error = new Error(); error.code = "unsupported_content_encoding"; throw error;
}
function joinUpstream(base, suffix, query) {
  const target = new URL(base);
  target.pathname = target.pathname.replace(/\/$/, "") + suffix;
  for (const [key, value] of query) target.searchParams.set(key, value);
  return target;
}
function loadCache(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return []; } }

function submittedOptimizer(state, input) {
  const optimizer = input ? updateOptimizerSettings(input, state.optimizer) : state.optimizer || { mode: "client" };
  if (optimizer.mode === "custom") {
    const endpoint = new URL(optimizer.baseUrl);
    const port = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
    if (["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) && port === state.port) {
      throw new Error("optimizer_endpoint_would_loop");
    }
  }
  return optimizer;
}

export function createGateway(state, dependencies = {}) {
  const events = new SubmissionEvents();
  const config = { auditPath: state.auditPath };
  const cacheFile = state.cachePath;
  const store = dependencies.store || new ReplacementStore({
    entries: cacheFile ? loadCache(cacheFile) : [],
    persist(entries) {
      if (!cacheFile) return;
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile + ".tmp", JSON.stringify(entries));
      fs.renameSync(cacheFile + ".tmp", cacheFile);
    }
  });
  const counters = { forwarded: 0, rewritten: 0, blocked: 0 };
  // Per-client milestones only. No request content or identifiers are retained here.
  const activity = { claude: {}, codex: {} };
  function statusMessage() {
    if (state.pendingRestore?.length) return "已停止改写，正在重试恢复直连 " + state.pendingRestore.join("、");
    if (state.pendingEnable?.length) return "部分客户端未接入，请检查配置后重新开启 " + state.pendingEnable.join("、");
    return state.enabled ? "已保存。重开变更的 Codex 或 Claude Code 以加载新地址。" : "总开关已关闭，已保留客户端选择。";
  }
  function switches() {
    const clients = Object.keys(state.routes || {}).filter(name => !state.clients?.[name] || fs.existsSync(state.clients[name].file));
    if (piDetected(dependencies.piHome)) clients.push("pi");
    return { enabled: state.enabled !== false, clientEnabled: clientPreferences(state), clients,
      pendingEnable: state.pendingEnable || [], pendingRestore: state.pendingRestore || [], message: statusMessage() };
  }
  let active = 0;
  const server = http.createServer((request, response) => {
    active++;
    response.once("close", () => { active--; });
    handleRequest(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: "gateway_request_failed" });
      else response.destroy();
    });
  });
  async function handleRequest(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/healthz" && request.method === "GET") return send(response, 200, { ok: true, version: GATEWAY_VERSION, idleUpgrade: true, instance: state.instance, mode: state.enabled === false ? "disabled" : "replace_input", enabled: state.enabled !== false, strict: state.enabled !== false, counters });
    const controlBase = `/${state.token}`;
    const isUi = url.pathname === `${controlBase}/ui` || url.pathname === `${controlBase}/ui/`;
    const isControl = url.pathname.startsWith(`${controlBase}/control/`);
    const expectedOrigin = `http://127.0.0.1:${state.port}`;
    if (request.headers.origin || request.headers["sec-fetch-site"]) {
      if (!isUi && !isControl) return send(response, 403, { error: "browser_origins_not_supported" });
      if (request.headers.origin && request.headers.origin !== expectedOrigin) return send(response, 403, { error: "invalid_control_origin" });
      if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin" && !isUi) return send(response, 403, { error: "invalid_control_origin" });
    }
    if (isUi && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'", "x-content-type-options": "nosniff" });
      response.end(CONTROL_PANEL_HTML);
      return;
    }
    if (state.stopped) return send(response, 503, { error: "gateway_stopping" });
    if (url.pathname === controlBase + "/control/upgrade" && request.method === "POST") {
      if (!dependencies.stateFile) return send(response, 400, { error: "gateway_state_file_unknown" });
      // The current request is counted. Check and close in the same event-loop turn.
      if (active > 1 || events.hasUnclaimed()) return send(response, 409, { error: "gateway_busy" });
      saveGatewayState(dependencies.stateFile, { ...state, stopped: true });
      state.stopped = true;
      server.close();
      return send(response, 200, { stopping: true });
    }
    if (isControl && url.pathname === controlBase + "/control/diagnostics" && request.method === "GET") {
      return send(response, 200, { activity, ...switches() });
    }
    if (isControl && url.pathname === controlBase + "/control/submission" && request.method === "POST") {
      const event = JSON.parse((await bodyBytes(request)).toString("utf8"));
      const recorded = clientEnabled(state, "claude") && events.record(event);
      if (recorded) activity.claude.hook = Date.now();
      else if (event?.missingPromptId === true) activity.claude.missingPromptId = Date.now();
      return send(response, 200, { recorded });
    }
    if (isControl && url.pathname === `${controlBase}/control/settings` && request.method === "GET") {
      return send(response, 200, { ...switches(), optimizer: publicOptimizerSettings(state.optimizer) });
    }
    if (isControl && url.pathname === `${controlBase}/control/settings` && request.method === "POST") {
      try {
        const input = JSON.parse((await bodyBytes(request)).toString("utf8"));
        const optimizer = submittedOptimizer(state, input.optimizer);
        const enabled = typeof input.enabled === "boolean" ? input.enabled : state.enabled !== false;
        if (!dependencies.stateFile) throw new Error("gateway_state_file_unknown");
        applyGatewayEnabled(state, enabled, { stateFile: dependencies.stateFile, optimizer, clientEnabled: input.clientEnabled });
        return send(response, 200, { ok: true, ...switches() });
      } catch (error) {
        const code = /^[a-z0-9_]+$/.test(error.message || "") ? error.message : "settings_update_failed";
        return send(response, 400, { error: code });
      }
    }
    if (isControl && url.pathname === `${controlBase}/control/test-model` && request.method === "POST") {
      try {
        const fallback = { protocol: "responses", baseUrl: "", model: "", headers: {}, source: "promptx_custom_model" };
        const payload = JSON.parse((await bodyBytes(request)).toString("utf8") || "{}");
        if (payload.optimizer?.clearApiKey) return send(response, 400, { error: "save_key_removal_first" });
        const optimizer = submittedOptimizer(state, payload.optimizer);
        const descriptor = optimizerDescriptor({ ...state, optimizer }, fallback);
        if (descriptor === fallback) return send(response, 400, { error: "select_custom_optimizer_model_first" });
        const input = { user_prompt: "How are you?", messages: [] };
        const prepared = prepareRewrite(input);
        const generated = await callClientModel(descriptor, prepared, { timeoutMs: state.rewriteTimeoutMs || 40000 });
        const result = acceptRewrite({ ...input, messages: prepared.messages }, generated.text, { model: generated.model, model_source: generated.source });
        if (result.fallback) return send(response, 422, { error: result.fallback_reason || "rewrite_validation_failed" });
        const timing = generated.timing;
        const strategy = timing.compatibility_retry ? "模型不支持加速参数，已用默认设置重试" :
          timing.reasoning_field === "default" ? "模型默认设置" : "已请求降低推理开销";
        return send(response, 200, { ok: true, model: generated.model, original_prompt: input.user_prompt, optimized_prompt: result.optimized_prompt,
          strategy, elapsed_ms: timing.body_ms, headers_ms: timing.headers_ms });
      } catch (error) {
        const code = /^[a-z0-9_]+$/.test(error.code || error.message || "") ? (error.code || error.message) : "optimizer_test_failed";
        return send(response, 502, { error: code });
      }
    }
    if (url.pathname === `/${state.token}/control/stop` && request.method === "POST") {
      if (!dependencies.stateFile) return send(response, 400, { error: "gateway_state_file_unknown" });
      applyGatewayEnabled(state, false, { stateFile: dependencies.stateFile });
      if (state.pendingRestore.length) return send(response, 409, { error: "client_restore_pending" });
      saveGatewayState(dependencies.stateFile, { ...state, stopped: true });
      state.stopped = true;
      send(response, 200, { stopping: true });
      setTimeout(() => { server.closeAllConnections(); server.close(); }, 100);
      return;
    }
    const prefix = `/${state.token}/`;
    if (!url.pathname.startsWith(prefix)) return send(response, 404, { error: "not_found" });
    const rest = url.pathname.slice(prefix.length);
    const slash = rest.indexOf("/");
    const routeId = slash < 0 ? rest : rest.slice(0, slash);
    const route = state.routes?.[routeId];
    if (!route) return send(response, 404, { error: "unknown_route" });
    const suffix = slash < 0 ? "/" : rest.slice(slash);
    const inference = /\/(?:responses(?:\/compact)?|chat\/completions|messages)$/.test(suffix);
    const compaction = suffix.endsWith("/responses/compact");
    const trace = inference && !compaction && Object.hasOwn(activity, routeId) ? activity[routeId] : null;
    if (trace) trace.request = Date.now();
    const requestId = randomUUID();
    const startedAt = Date.now();
    let bytes;
    let replacement;
    try {
      bytes = await bodyBytes(request);
      if (inference && clientEnabled(state, routeId)) {
        if (request.method !== "POST") return send(response, 405, { error: "post_required" });
        let body;
        try { body = JSON.parse(decodeBody(bytes, request.headers["content-encoding"]).toString("utf8")); }
        catch { body = {}; }
        const protocol = compaction || suffix.endsWith("/responses") ? "responses" : suffix.includes("/chat/completions") ? "chat" : "anthropic";
        const headers = cleanHeaders(request.headers, true);
        const clientDescriptor = { protocol, baseUrl: joinUpstream(route.upstream, "", url.searchParams).toString(), model: body?.model, headers, source: "gateway_forwarded_auth" };
        const context = submissionContext({ client: routeId, body, headers }, events, dependencies.codexHome);
        replacement = await replaceModelRequest(body, {
          store, routeId: digest([state.instance, routeId, route.upstream, headers.authorization, headers["x-api-key"], state.optimizer]),
          client: routeId, cachedOnly: compaction,
          sessionKey: context.sessionKey, confirm: async candidate => {
            const confirmed = await (dependencies.confirm || context.confirm)?.(candidate);
            if (trace) trace[confirmed ? "matched" : "unmatched"] = Date.now();
            return confirmed;
          },
          rewrite: dependencies.rewrite || (async input => {
            const descriptor = optimizerDescriptor(state, clientDescriptor);
            return rewriteGatewayInput(input, descriptor, {
              callModel: callClientModel,
              timeoutMs: state.rewriteTimeoutMs || 40000
            });
          })
        });
        if (replacement.changed) bytes = Buffer.from(JSON.stringify(replacement.body));
        if (replacement.newlyOptimized) {
          if (trace) trace[replacement.original_prompt === replacement.optimized_prompt ? "kept" : "edited"] = Date.now();
          counters.rewritten++;
          writeAudit(config, {
            type: "gateway_submission", client: routeId, request_id: requestId,
            original_prompt: replacement.original_prompt, optimized_prompt: replacement.optimized_prompt,
            delivery: "replace_input", replacement_applied: replacement.changed, result: replacement.result
          });
        }
      }
    } catch (error) {
      counters.blocked++;
      if (trace) trace.blocked = Date.now();
      const reason = typeof error.code === "string" && /^[a-z0-9_]+$/.test(error.code) ? error.code : "invalid_model_request";
      writeAudit(config, { type: "gateway_blocked", client: routeId, request_id: requestId, delivery: "blocked", reason,
        elapsed_ms: Date.now() - startedAt, result: error.result, diagnostics: error.diagnostics });
      return send(response, 422, { error: { type: "promptx_rewrite_failed", code: reason, message: describeGatewayBlock(reason), request_id: requestId } });
    }
    const target = joinUpstream(route.upstream, suffix, url.searchParams);
    const headers = cleanHeaders(request.headers, Boolean(replacement?.changed));
    headers.host = target.host;
    if (bytes.length || request.method === "POST") headers["content-length"] = bytes.length;
    const transport = target.protocol === "https:" ? https : http;
    const upstream = transport.request(target, { method: request.method, headers }, upstreamResponse => {
      counters.forwarded++;
      if (trace && replacement?.newlyOptimized)
        trace[upstreamResponse.statusCode >= 200 && upstreamResponse.statusCode < 300 ? "accepted" : "rejected"] = Date.now();
      response.writeHead(upstreamResponse.statusCode, { ...cleanHeaders(upstreamResponse.headers), "x-promptx-request-id": requestId });
      upstreamResponse.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
      if (replacement?.changed) writeAudit(config, { type: "gateway_delivery", client: routeId, request_id: requestId, delivery: "replace_input", upstream_status: upstreamResponse.statusCode, cache_hit: !replacement.newlyOptimized });
    });
    upstream.on("error", error => {
      if (trace) trace.connectionError = Date.now();
      const reason = /^[A-Z0-9_]+$/.test(error.code || "") ? error.code : "upstream_connection_failed";
      writeAudit(config, { type: "gateway_upstream_error", client: routeId, request_id: requestId, reason });
      if (!response.headersSent) send(response, 502, { error: { type: "promptx_upstream_unavailable", code: reason, message: "PromptX could not connect to the upstream model.", request_id: requestId } });
      else response.destroy();
    });
    upstream.setTimeout(120000, () => upstream.destroy());
    response.on("close", () => { if (!response.writableFinished) upstream.destroy(); });
    upstream.end(bytes);
  }
  // Never allow a WebSocket upgrade to bypass replacement. Installed Codex
  // routes explicitly disable WebSocket transport and retain HTTP SSE streaming.
  server.on("upgrade", (_request, socket) => { socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
  return server;
}

export async function runGateway(state, stateFile) {
  const server = createGateway(state, { stateFile });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(state.port, "127.0.0.1", resolve); });
  try {
    if (state.stopped || state.version !== GATEWAY_VERSION) {
      state.version = GATEWAY_VERSION;
      state.stopped = false;
      saveGatewayState(stateFile, state);
    }
    const watcher = spawn(state.executable, [...state.args, "gateway-watch", "--state", stateFile, "--instance", state.instance, "--pid", String(process.pid)], {
      detached: true, windowsHide: true, stdio: "ignore"
    });
    await new Promise((resolve, reject) => { watcher.once("spawn", resolve); watcher.once("error", reject); });
    watcher.unref();
  } catch (error) {
    server.close();
    throw error;
  }
  const retry = setInterval(() => {
    try { retryClientRestore(state, stateFile); }
    catch { process.stderr.write("[promptx] client restore pending\n"); }
  }, 2000);
  retry.unref();
  server.once("close", () => clearInterval(retry));
  setTimeout(() => refreshHistory(state.auditPath), 0).unref();
  process.stderr.write(`[promptx] PromptX local service listening on 127.0.0.1:${state.port}\n`);
  return server;
}
