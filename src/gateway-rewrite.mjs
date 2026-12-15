import { acceptRewrite, prepareRewrite } from "./rewrite-policy.mjs";

const TRANSIENT_ERRORS = new Set(["client_model_http_502", "client_model_http_503", "client_model_http_504"]);
const MIN_RETRY_TIME_MS = 1000;

export async function rewriteGatewayInput(input, descriptor, { callModel, timeoutMs }) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const prepared = prepareRewrite(input);
  const checkedInput = { ...input, messages: prepared.messages };
  const diagnostics = {
    protocol: descriptor.protocol, model: descriptor.model,
    prompt_chars: prepared.original_prompt.length,
    context_chars: prepared.messages.reduce((total, item) => total + item.content.length, 0),
    attempts: []
  };
  const generate = async (request, budget) => {
    const attemptStart = Date.now();
    const timing = {};
    diagnostics.attempts.push(timing);
    try {
      const generated = await callModel(descriptor, request, {
        timeoutMs: budget, timing, allowCompatibilityRetry: diagnostics.attempts.length === 1
      });
      const validationStart = Date.now();
      const result = acceptRewrite(checkedInput, generated.text, {
        model: generated.model, model_source: generated.source, usage: generated.usage,
        context: { source: "outgoing_request", message_count: prepared.messages.length }
      });
      timing.validation_ms = Date.now() - validationStart;
      timing.usage = generated.usage;
      timing.flags = result.validation.flags;
      return { ...result, diagnostics, elapsed_ms: Date.now() - started };
    } catch (error) {
      timing.error = /^client_[a-z0-9_]+$/.test(error.code) ? error.code : "client_model_request_failed";
      error.diagnostics = diagnostics;
      throw error;
    } finally {
      timing.elapsed_ms = Date.now() - attemptStart;
    }
  };

  let first;
  try {
    first = await generate(prepared, timeoutMs);
  } catch (error) {
    const remaining = deadline - Date.now();
    if (diagnostics.attempts[0].compatibility_retry || !TRANSIENT_ERRORS.has(error.code) || remaining < MIN_RETRY_TIME_MS) throw error;
    return generate(prepared, remaining);
  }
  const remaining = deadline - Date.now();
  if (diagnostics.attempts[0].compatibility_retry || !first.fallback || remaining < MIN_RETRY_TIME_MS) return first;

  // Retry with the same source and validation rules. Never forward the rejected rewrite.
  return generate({ ...prepared, system: correctionInstructions(prepared.system, first.validation.flags) }, remaining);
}

export function correctionInstructions(system, flags) {
  const correction = [
    "第一次输出未通过校验。请重新生成 JSON。",
    "仅输出一个合法 JSON 对象，不加说明或 Markdown。字符串内换行必须转义为 \\n。简短回复和数字也要使用完整结构。",
    '结构示例：{"optimized_prompt":"请检查订单。","task_type":"检查","clarifying_questions":[],"changes":[],"context_bindings":[],"preserved_constraints":[],"level":"标准","checks":{"意图清晰":"已清楚","上下文":"已清楚","约束精确":"不适用","语义准确":"已清楚","可操作":"已清楚"}}。使用本次请求的内容，禁止照抄示例。',
    "逐字保留原文的数字、单位和明确限制。上下文引用必须与提供的原句一致，无法核实的指代保留原样。",
    ...(flags.includes("unsupported_context_binding") ? [
      "上次的历史引用无法核实。这次保留原指代，不根据历史补充对象或事实，context_bindings 必须为 []。只整理最新请求的问法，必要时可原样保留。"
    ] : []),
    "校验项：" + flags.join(", ")
  ].join("\n");
  return system + "\n\n" + correction;
}

export function describeGatewayBlock(reason) {
  if (/^client_model_http_40[13]$/.test(reason))
    return "PromptX 的改写请求被模型服务拒绝（HTTP " + reason.slice(-3) + "）。请检查改写模型的访问权限，或关闭自动优化后重试。";
  if (/^client_model_http_\d{3}$/.test(reason))
    return "PromptX 改写模型返回 HTTP " + reason.slice(-3) + "，本次消息未发送。请检查模型服务，或关闭自动优化后重试。";
  if (reason === "client_model_timeout")
    return "PromptX 等待改写模型响应超时，尚未发送给任务模型。请检查改写模型响应速度，或关闭自动优化后重试。";
  if (reason === "client_model_request_failed")
    return "PromptX 请求改写模型失败，尚未发送给任务模型。请检查网络和模型服务后重试。";
  if (reason === "invalid_model_json" || reason === "invalid_rewrite_schema")
    return "PromptX 改写模型返回的格式不正确，消息尚未发送给任务模型。请重试或更换改写模型。";
  if (reason === "numeric_constraint_lost")
    return "PromptX 改写未保留原文中的数字或单位，本次消息未发送。请重试，或关闭自动优化后发送。";
  if (reason === "unsupported_context_binding")
    return "PromptX 无法在对话历史中核实改写引用的内容，消息未发送。请明确指代对象或重试。";
  if (reason === "historical_constraint_lost" || reason === "explicit_constraint_lost")
    return "PromptX 改写遗漏了用户要求，本次消息未发送。请重试，或关闭自动优化后发送。";
  return "PromptX 未能完成改写，本次消息未发送（" + reason + "）。请重试，或关闭自动优化后发送。";
}
