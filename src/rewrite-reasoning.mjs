// Match exact hybrid models. A related model may require thinking, or the
// same model may expose a different control on another wire protocol.
const CLAUDE = /^claude-(?:3-7-sonnet|(?:sonnet|opus)-4(?:-[0156])?|haiku-4-5)(?:-\d{8})?$/;
const GLM = /^glm-(?:4\.(?:5|6|6v|7)(?:-air|-flash)?|5(?:\.[12])?)$/;
const DEEPSEEK = /^deepseek-(?:v3\.2|v4-(?:flash|pro))$/;
const KIMI = /^kimi-k2\.[56]$/;
const QWEN = /^qwen3(?:-(?:8b|14b|32b|30b-a3b|235b-a22b)|\.[56]-(?:plus|flash)(?:-\d{4}-\d{2}-\d{2})?)$/;
const OPENAI = /^(?:gpt-5(?:\.[1245])?(?:-mini|-nano|-codex)?|o3(?:-mini)?|o4-mini)(?:-\d{4}-\d{2}-\d{2})?$/;

export function rewriteReasoning({ model, protocol }) {
  const name = typeof model === "string" ? model.toLowerCase().replace(/^(?:openai|anthropic|z-ai|deepseek|moonshotai|qwen)\//, "") : "";
  const hybrid = GLM.test(name) || DEEPSEEK.test(name) || KIMI.test(name);
  if (protocol === "anthropic" && (hybrid || CLAUDE.test(name) || QWEN.test(name))) return { thinking: { type: "disabled" } };
  if (protocol === "chat") {
    if (hybrid) return { thinking: { type: "disabled" } };
    if (QWEN.test(name)) return { enable_thinking: false };
    if (OPENAI.test(name)) return { reasoning_effort: "low" };
  }
  if (protocol === "responses") {
    if (/^deepseek-v4-(flash|pro)$/.test(name)) return { reasoning: { effort: "none" } };
    if (OPENAI.test(name) || name === "gpt-6.3-astra") return { reasoning: { effort: "low" } };
  }
  return {};
}

export function piRewriteReasoning(input) {
  const protocols = { "openai-completions": "chat", "openai-responses": "responses", "anthropic-messages": "anthropic" };
  return rewriteReasoning({ model: input.model, protocol: protocols[input.api] });
}

// Do not retry a permission failure, content rejection or unrelated bad request.
export function rejectsReasoningField(raw, field) {
  if (!field || !raw) return false;
  let message = raw;
  try {
    const data = JSON.parse(raw);
    const error = data?.error || data;
    message = [error?.param, error?.code, error?.message, typeof error === "string" ? error : ""].join(" ");
  } catch { /* Some compatibility gateways respond with plain text. */ }
  return new RegExp("\\b" + field + "\\b", "i").test(message) &&
    /unsupported|not (?:supported|permitted|allowed)|unknown (?:field|argument|parameter)|unrecognized|unexpected (?:field|argument|parameter)|extra inputs|invalid (?:value|parameter)|不支持|未知参数|不允许/i.test(message);
}
