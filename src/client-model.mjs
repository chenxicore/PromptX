import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { rewriteReasoning, rejectsReasoningField } from "./rewrite-reasoning.mjs";

function jsonFile(file) { try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return {}; } }
function codedError(code) { const error = new Error(code); error.code = code; return error; }

export function resolveClientModel(client, input = {}, options = {}) {
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  if (client === "codex") {
    const root = options.codexHome || env.CODEX_HOME || path.join(home, ".codex");
    let settings;
    try { settings = parse(fs.readFileSync(path.join(root, "config.toml"), "utf8"), { unsafeKeyBehaviour: "throw" }); }
    catch { throw codedError("codex_config_unreadable"); }
    const providerName = settings.model_provider || "openai";
    const provider = settings.model_providers?.[providerName] || {};
    const auth = jsonFile(path.join(root, "auth.json"));
    const headers = { ...provider.http_headers };
    for (const [key, name] of Object.entries(provider.env_http_headers || {})) if (env[name]) headers[key] = env[name];
    if (provider.env_key && !env[provider.env_key]) throw codedError("client_auth_unavailable");
    const key = (provider.env_key && env[provider.env_key]) || provider.experimental_bearer_token || (provider.requires_openai_auth !== false ? env.OPENAI_API_KEY || auth.OPENAI_API_KEY : undefined);
    if (key && !Object.keys(headers).some(name => name.toLowerCase() === "authorization")) headers.authorization = `Bearer ${key}`;
    if (!key && !Object.keys(headers).some(name => /authorization|api.key/i.test(name)) && provider.requires_openai_auth !== false) throw codedError("native_client_required");
    if (providerName === "openai" && !key) throw codedError("native_client_required");
    const model = input.model || settings.model;
    if (!model) throw codedError("client_model_unknown");
    return { protocol: provider.wire_api === "chat" ? "chat" : "responses", baseUrl: provider.base_url || "https://api.openai.com/v1", model, headers, source: "codex_config", query: provider.query_params };
  }
  if (client === "claude") {
    const root = options.claudeHome || env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    const settings = jsonFile(path.join(root, "settings.json"));
    // Claude settings.env overrides inherited environment values.
    const values = { ...env, ...settings.env };
    const headers = {};
    if (values.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${values.ANTHROPIC_AUTH_TOKEN}`;
    else if (values.ANTHROPIC_API_KEY) headers["x-api-key"] = values.ANTHROPIC_API_KEY;
    else throw codedError("native_client_required");
    let model = input.model || values.ANTHROPIC_MODEL || settings.model;
    if (typeof model === "string" && (model.includes("[") || ["default", "opusplan"].includes(model))) throw codedError("native_client_required");
    const alias = { opus: "ANTHROPIC_DEFAULT_OPUS_MODEL", sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL", haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL" }[model];
    if (alias) model = values[alias];
    if (!model) throw codedError("native_client_required");
    return { protocol: "anthropic", baseUrl: values.ANTHROPIC_BASE_URL || "https://api.anthropic.com", model, headers, source: "claude_config" };
  }
  throw codedError("unsupported_client");
}

export function modelRequest(descriptor, request) {
  const url = new URL(descriptor.baseUrl);
  const base = url.pathname.replace(/\/$/, "");
  const endpoint = descriptor.protocol === "responses" ? "/responses" : descriptor.protocol === "chat" ? "/chat/completions" : (base.endsWith("/v1") ? "/messages" : "/v1/messages");
  url.pathname = `${base}${endpoint}`;
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw codedError("invalid_client_endpoint");
  for (const [key, value] of Object.entries(descriptor.query || {})) url.searchParams.set(key, value);
  let body;
  if (descriptor.protocol === "responses") {
    body = { model: descriptor.model, instructions: request.system, input: [{ role: "user", content: [{ type: "input_text", text: request.user }] }], tools: [], max_output_tokens: 2600, store: false, stream: false };
  } else if (descriptor.protocol === "anthropic") {
    body = { model: descriptor.model, system: request.system, max_tokens: 2600, messages: [{ role: "user", content: request.user }], stream: false };
  } else {
    body = { model: descriptor.model, messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }], stream: false };
  }
  Object.assign(body, rewriteReasoning(descriptor));
  const passthroughHeaders = Object.fromEntries(Object.entries(descriptor.headers || {}).filter(([key]) => !["accept", "content-length", "content-encoding"].includes(key.toLowerCase())));
  return { url: url.toString(), body, headers: { ...passthroughHeaders, "content-type": "application/json", accept: "application/json", ...(descriptor.protocol === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}) } };
}

export function responseText(data, protocol) {
  if (protocol === "responses") return data.output_text || (data.output || []).flatMap(item => item.content || []).filter(item => ["output_text", "text"].includes(item.type)).map(item => item.text).join("");
  if (protocol === "anthropic") return (data.content || []).filter(item => item.type === "text").map(item => item.text).join("");
  return data.choices?.[0]?.message?.content || "";
}

async function readModelBody(response, timing, start) {
  if (!response.body) return response.text();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    timing.first_byte_ms ??= Date.now() - start;
    bytes += chunk.length;
    if (bytes > 8000000) throw codedError("client_response_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
}

async function reasoningRejected(response, field) {
  if (!field || ![400, 422].includes(response.status) || !response.body) return false;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16384) return false;
    chunks.push(chunk);
  }
  return rejectsReasoningField(Buffer.concat(chunks).toString("utf8"), field);
}

export async function callClientModel(descriptor, request, options = {}) {
  const fetchRequest = options.fetch || fetch;
  const start = Date.now();
  const timing = options.timing || {};
  const controller = new AbortController();
  const budget = options.timeoutMs || 40000;
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const prepared = modelRequest(descriptor, request);
    let field = Object.keys(rewriteReasoning(descriptor))[0];
    if (options.omitReasoning && field) {
      delete prepared.body[field];
      field = undefined;
    }
    const send = () => fetchRequest(prepared.url, { method: "POST", headers: prepared.headers, body: JSON.stringify(prepared.body), signal: controller.signal, redirect: "error" });
    timing.reasoning_field = field || "default";
    let response = await send();
    if (options.allowCompatibilityRetry !== false && await reasoningRejected(response, field) && budget - (Date.now() - start) >= 1000) {
      timing.compatibility_retry = { status: response.status, elapsed_ms: Date.now() - start };
      delete prepared.body[field];
      response = await send();
    }
    timing.headers_ms = Date.now() - start;
    if (!response.ok) {
      controller.abort();
      throw codedError(`client_model_http_${response.status}`);
    }
    const raw = await readModelBody(response, timing, start);
    timing.body_ms = Date.now() - start;
    if (raw.length > 2000000) throw codedError("client_response_too_large");
    let data;
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        try { const event = JSON.parse(line.slice(5)); if (event.type === "response.completed") data = event.response; } catch { /* non-JSON SSE terminator */ }
      }
    } else data = JSON.parse(raw);
    if (!data || data.status === "incomplete") throw codedError("client_response_incomplete");
    const text = responseText(data, descriptor.protocol);
    if (!text) throw codedError("client_response_empty");
    const usage = data.usage ? Object.fromEntries(["input_tokens", "output_tokens", "total_tokens", "prompt_tokens", "completion_tokens"].filter(key => typeof data.usage[key] === "number").map(key => [key, data.usage[key]])) : undefined;
    return { text, model: descriptor.model, source: descriptor.source, usage, timing };
  } catch (error) {
    // Never pass response bodies, endpoint credentials or raw fetch errors into
    // audit logs or the host conversation.
    // AbortError is a DOMException with a numeric code in Node's fetch implementation.
    if (typeof error?.code === "string" && error.code.startsWith("client_")) throw error;
    if (controller.signal.aborted) throw codedError("client_model_timeout");
    throw codedError("client_model_request_failed");
  } finally { clearTimeout(timer); }
}
