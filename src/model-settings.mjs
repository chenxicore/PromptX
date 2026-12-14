import { protectSecret, unprotectSecret } from "./secret-store.mjs";

const PROTOCOLS = new Set(["responses", "chat", "anthropic"]);

export function publicOptimizerSettings(optimizer = {}) {
  return {
    mode: optimizer.mode === "custom" ? "custom" : "client",
    protocol: optimizer.protocol || "responses",
    baseUrl: optimizer.baseUrl || "",
    model: optimizer.model || "",
    hasApiKey: Boolean(optimizer.encryptedApiKey)
  };
}

export function updateOptimizerSettings(input, previous = {}) {
  const mode = input.mode === "custom" ? "custom" : "client";
  const next = { ...previous, mode };
  if (input.clearApiKey) delete next.encryptedApiKey;
  if (mode !== "custom") return next;
  if (input.clearApiKey) return { ...next, mode: "client" };
  const protocol = String(input.protocol || "responses");
  if (!PROTOCOLS.has(protocol)) throw new Error("invalid_optimizer_protocol");
  let endpoint;
  try { endpoint = new URL(String(input.baseUrl || "")); } catch { throw new Error("invalid_optimizer_endpoint"); }
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) throw new Error("invalid_optimizer_endpoint");
  const model = String(input.model || "").trim();
  if (!model || model.length > 200) throw new Error("optimizer_model_required");
  const apiKey = String(input.apiKey || "").trim();
  if (apiKey) next.encryptedApiKey = protectSecret(apiKey);
  if (!next.encryptedApiKey) throw new Error("optimizer_api_key_required");
  next.protocol = protocol;
  next.baseUrl = endpoint.toString().replace(/\/$/, "");
  next.model = model;
  return next;
}

export function optimizerDescriptor(state, fallback, input = {}) {
  const settings = state.optimizer || { mode: "client" };
  if (settings.mode !== "custom") return fallback;
  const encryptedApiKey = input.apiKey ? protectSecret(input.apiKey) : settings.encryptedApiKey;
  if (!encryptedApiKey) throw new Error("optimizer_api_key_required");
  const apiKey = input.apiKey || unprotectSecret(encryptedApiKey);
  const headers = settings.protocol === "anthropic" ? { "x-api-key": apiKey } : { authorization: `Bearer ${apiKey}` };
  return { protocol: settings.protocol, baseUrl: settings.baseUrl, model: settings.model, headers, source: "promptx_custom_model" };
}
