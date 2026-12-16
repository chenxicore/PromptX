import { priorityLiterals, explicitConstraints, findMissing, protectBlocks, restoreBlocks, retainsConstraint } from "./rewrite-constraints.mjs";
import { compactConversation } from "./conversation.mjs";

import { editorInstructions } from "./rewrite-strategy.mjs";

export function prepareRewrite(input) {
  const prompt = String(input.user_prompt ?? input.prompt ?? "");
  const messages = compactConversation(input.messages || [], { currentPrompt: prompt });
  const masked = protectBlocks(prompt).prompt;
  const data = { recent_conversation: messages, latest_user_request: masked };
  const keep = priorityLiterals(prompt);
  if (keep.length) data.keep = keep;
  return { system: editorInstructions(masked, messages), user: JSON.stringify(data), messages, original_prompt: prompt };
}

export function parseRewrite(value) {
  if (typeof value !== "string") return value;
  const text = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(text); }
  catch (error) {
    // Some editors emit literal line breaks in a quoted JSON value. Also
    // tolerate a trailing comma, but never guess missing quotes or braces.
    let quoted = false;
    let start = 0;
    const parts = [];
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quoted && char === "\\") { i++; continue; }
      if (char === '"') quoted = !quoted;
      if (!quoted && char === "," && /^\s*[}\]]/.test(text.slice(i + 1))) {
        parts.push(text.slice(start, i));
        start = i + 1;
        continue;
      }
      if (!quoted || !["\n", "\r", "\t"].includes(char)) continue;
      parts.push(text.slice(start, i), JSON.stringify(char).slice(1, -1));
      start = i + 1;
    }
    if (!parts.length) throw error;
    return JSON.parse(parts.join("") + text.slice(start));
  }
}

function activeRestrictions(messages) {
  const active = new Set();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const clause of message.content.split(/[，。；！？,;!?\n]/u)) {
      // Only an explicit later permission for code edits cancels the matching ban.
      if (/^(?:好的[，,]?)?(?:现在|接下来|这次|目前|已经|我|已|你|请|\s)*(?:允许|可以|同意|授权)(?:你|直接|开始|\s)*(?:修改|改动|更改|编辑|改)(?:一下)?代码(?:了|吧)?\s*$/u.test(clause)) {
        for (const value of active) {
          if (/^(?:不要|不得|不能|禁止|不允许|严禁|不准)(?:直接)?(?:修改|改动|更改|编辑|改)代码$/u.test(value)) active.delete(value);
        }
      }
      for (const value of explicitConstraints(clause)) {
        if (/^(不要|不得|不能|禁止|只能|仅限|不允许|严禁|不准|只允许|仅允许|do not\b|must not\b|never\b)/iu.test(value)) active.add(value);
      }
    }
  }
  return [...active];
}

function normalizeConstraint(text) {
  return text.trim().replace(/[。；.!?;！？]+$/u, "");
}

export function checkRewrite(input, result, options = {}) {
  const flags = [];
  const original = String(input.user_prompt ?? input.prompt ?? "");
  const context = (input.messages || []).map(message => message.content).join("\n");
  if (!result || typeof result.optimized_prompt !== "string" || !result.optimized_prompt.trim()) return { valid: false, flags: ["invalid_rewrite_schema"], method: "schema_and_evidence" };
  for (const key of ["clarifying_questions", "changes", "context_bindings", "preserved_constraints"]) {
    if (!Array.isArray(result[key])) flags.push("invalid_rewrite_schema");
  }
  if (typeof result.task_type !== "string") flags.push("invalid_rewrite_schema");
  for (const key of ["clarifying_questions", "changes", "preserved_constraints"]) {
    if (Array.isArray(result[key]) && result[key].some(item => typeof item !== "string")) flags.push("invalid_rewrite_schema");
  }
  if (flags.includes("invalid_rewrite_schema")) return { valid: false, flags: ["invalid_rewrite_schema"], method: "schema_and_evidence" };
  if (result.optimized_prompt.length > Math.max(original.length * 2, original.length + (options.maxAddedChars || 2500))) flags.push("excessive_expansion");
  for (const binding of result.context_bindings || []) {
    if (!binding || typeof binding.reference !== "string" || typeof binding.evidence !== "string" || typeof binding.resolved !== "string") { flags.push("invalid_binding"); continue; }
    // The reference may be a normalized phrase (for example, a short follow-up
    // resolved into a full task name). Traceability comes from the literal
    // historical evidence quote below, so requiring the normalized reference
    // to appear verbatim in the latest message rejects valid rewrites.
    if (!binding.reference.trim()) flags.push("empty_binding_reference");
    if (binding.evidence.length < 4 || !context.includes(binding.evidence)) flags.push("unsupported_context_binding");
    if (!binding.resolved.trim()) flags.push("empty_binding_resolution");
  }
  const historicalUserText = (input.messages || []).filter(message => message.role === "user").map(message => message.content).join("\n");
  const historicalConstraints = [...result.preserved_constraints, ...(input.requiredHistory || [])].map(normalizeConstraint)
    .filter(quote => quote && historicalUserText.includes(quote));
  if (/^(?:继续|接着|照做|按(?:刚才|之前|上面|这个)|就这么做|continue\b|go ahead\b)/iu.test(original.trim())) {
    historicalConstraints.push(...activeRestrictions(input.messages || []));
  }
  const missing = findMissing(original, result.optimized_prompt, [...new Set(historicalConstraints)]);
  flags.push(...Object.keys(missing));
  // This is a mechanical guard, not a claimed independent semantic proof.
  return { valid: flags.length === 0, flags: [...new Set(flags)], ...(flags.length ? { missing, requiredHistory: [...new Set(historicalConstraints)] } : {}), method: "schema_and_evidence", semantic_equivalence_verified: false };
}

export function originalFallback(input, code, metadata = {}) {
  return { optimized_prompt: String(input.user_prompt ?? input.prompt ?? ""), task_type: "unknown", should_ask: false, clarifying_questions: [], changes: [], context_bindings: [], preserved_constraints: [], backend: "original_fallback", fallback: true, fallback_reason: code, validation: { valid: false, flags: [code], method: "schema_and_evidence" }, optimizer_version: "0.5.28", ...metadata };
}

const DIMENSIONS = ["意图清晰", "上下文", "约束精确", "语义准确", "可操作"];

// Optional reporting metadata must never turn an otherwise valid rewrite into a retry.
function reviewFields(result, changed) {
  const level = ["轻量", "标准", "深入"].includes(result.level) ? result.level : undefined;
  const checks = {};
  for (const name of DIMENSIONS) {
    const value = result.checks?.[name];
    if (value === "已改善" && !changed) continue;
    if (["已清楚", "待补充", "已改善"].includes(value) || (name === "约束精确" && value === "不适用")) checks[name] = value;
  }
  return { level, checks, changes: changed ? result.changes.slice(0, 4) : [] };
}

export function acceptRewrite(input, raw, metadata = {}) {
  let result;
  try { result = parseRewrite(raw); } catch { return originalFallback(input, "invalid_model_json", metadata); }
  if (typeof result?.optimized_prompt === "string") {
    const blocks = protectBlocks(String(input.user_prompt ?? input.prompt ?? "")).blocks;
    if (blocks.length && result.optimized_prompt.includes("[[PX_CODE_")) {
      const restored = restoreBlocks(result.optimized_prompt, blocks);
      if (restored === null) return originalFallback(input, "code_block_changed", metadata);
      result = { ...result, optimized_prompt: restored };
    }
    // Only reporting fields can be absent. Evidence and restrictions are validated as supplied.
    result = { changes: [], clarifying_questions: [], ...result };
  }
  const validation = checkRewrite(input, result);
  if (!validation.valid) return { ...originalFallback(input, validation.flags[0], metadata), validation };
  const userConstraints = [String(input.user_prompt ?? input.prompt ?? ""), ...(input.messages || []).filter(message => message.role === "user").map(message => message.content)].join("\n");
  const preservedConstraints = result.preserved_constraints.map(normalizeConstraint)
    .filter(item => item && userConstraints.includes(item) && retainsConstraint(result.optimized_prompt, item));
  const optimized_prompt = result.optimized_prompt.trim();
  const changed = optimized_prompt !== String(input.user_prompt ?? input.prompt ?? "").trim();
  return { optimized_prompt, task_type: result.task_type, should_ask: result.clarifying_questions.length > 0,
    clarifying_questions: result.clarifying_questions.slice(0, 3), ...reviewFields(result, changed),
    context_bindings: result.context_bindings, preserved_constraints: preservedConstraints, backend: "client_model",
    fallback: false, validation, optimizer_version: "0.5.28", ...metadata };
}
