import { prepareRewrite, acceptRewrite, originalFallback } from "./rewrite-policy.mjs";
import { resolveClientModel, callClientModel } from "./client-model.mjs";
import { callNativeModel } from "./native-model.mjs";

export async function rewriteWithClient(input, config, dependencies = {}) {
  const started = Date.now();
  const request = prepareRewrite(input);
  const metadata = { context: { source: input.contextSource || "provided_messages", message_count: request.messages.length, character_count: request.messages.reduce((sum, message) => sum + message.content.length, 0) } };
  try {
    const descriptor = (dependencies.resolveModel || resolveClientModel)(input.client, input, dependencies.clientOptions);
    const response = await (dependencies.callModel || callClientModel)(descriptor, request, { timeoutMs: config.rewriteTimeoutMs || 40000 });
    return acceptRewrite({ ...input, messages: request.messages }, response.text, { ...metadata, model: response.model, model_source: response.source, usage: response.usage, elapsed_ms: Date.now() - started });
  } catch (error) {
    if (error.code === "native_client_required") {
      try {
        const response = await (dependencies.nativeModel || callNativeModel)(input, request, config);
        return acceptRewrite({ ...input, messages: request.messages }, response.text, { ...metadata, model: response.model, model_source: "native_client", elapsed_ms: Date.now() - started });
      } catch (nativeError) {
        const reason = /^native_client_(?:http_\d+|timeout|failed)$/.test(nativeError.code || "") ? nativeError.code : "native_client_rewrite_failed";
        return originalFallback(input, reason, { ...metadata, elapsed_ms: Date.now() - started });
      }
    }
    return originalFallback(input, /^[a-z0-9_]+$/.test(error.code || "") ? error.code : "rewrite_failed", { ...metadata, elapsed_ms: Date.now() - started });
  }
}
