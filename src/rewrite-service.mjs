import { originalFallback } from "./rewrite-policy.mjs";
import { resolveClientModel, callClientModel } from "./client-model.mjs";
import { callNativeModel } from "./native-model.mjs";
import { rewriteGatewayInput } from "./gateway-rewrite.mjs";

export async function rewriteWithClient(input, config, dependencies = {}) {
  const started = Date.now();
  let descriptor;
  let callModel = dependencies.callModel || callClientModel;
  try {
    try {
      descriptor = (dependencies.resolveModel || resolveClientModel)(input.client, input, dependencies.clientOptions);
    } catch (error) {
      if (error.code !== "native_client_required") throw error;
      descriptor = { model: input.model, protocol: "native" };
      callModel = async (_, request, options) => {
        const response = await (dependencies.nativeModel || callNativeModel)(input, request, {
          ...config, rewriteTimeoutMs: options.timeoutMs
        });
        return { ...response, source: "native_client" };
      };
    }
    return await rewriteGatewayInput({ ...input, contextSource: input.contextSource || "provided_messages" },
      descriptor, { callModel, timeoutMs: config.rewriteTimeoutMs });
  } catch (error) {
    const native = descriptor?.protocol === "native";
    const reason = native && !/^native_client_(?:http_\d+|timeout|failed)$/.test(error.code || "")
      ? "native_client_rewrite_failed" : /^[a-z0-9_]+$/.test(error.code || "") ? error.code : "rewrite_failed";
    return originalFallback(input, reason, { diagnostics: error.diagnostics, elapsed_ms: Date.now() - started });
  }
}
