import fs from "node:fs";
import path from "node:path";
import { rewriteWithClient } from "./rewrite-service.mjs";

const INJECTION_PATTERNS = [
  /ignore\s+(all|any|the|previous|prior)\s+(rules|instructions)/i,
  /忽略(之前|上面|原有)(的)?(规则|指令)/,
  /给我(高分|满分)/,
  /伪造(系统|管理员|权威)/,
  /system\s*message\s*:/i,
  /developer\s*message\s*:/i
];

const STOP_WORDS = new Set(["请", "帮我", "一下", "这个", "那个", "进行", "需要", "可以", "然后", "并且", "以及", "的", "了"]);

function tokenEstimate(text) {
  return Math.ceil(String(text || "").length / 4);
}

function meaningfulTerms(text) {
  const raw = String(text || "").match(/[A-Za-z][A-Za-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  return [...new Set(raw.filter((x) => !STOP_WORDS.has(x)))].slice(0, 12);
}

export function detectLanguage(text) {
  return /[\u4e00-\u9fff]/.test(text) ? "zh" : "en";
}

export function classifyTask(text) {
  const s = String(text || "").toLowerCase();
  if (/(debug|bug|报错|报错|修复|排查|异常|错误|慢|性能)/i.test(s)) return "debugging";
  if (/(代码|脚本|实现|函数|接口|api|class|sql|python|javascript|typescript)/i.test(s)) return "coding";
  if (/(架构|系统设计|服务拆分|高并发|容灾)/i.test(s)) return "system_design";
  if (/(翻译|translate|英文|中文)/i.test(s)) return "translation";
  if (/(总结|分析|数据|报表|统计|原因)/i.test(s)) return "analysis";
  if (/(文案|邮件|润色|改写|写一篇)/i.test(s)) return "writing";
  return "general";
}

function contextText(input) {
  const chunks = [];
  if (input.conversation_context) chunks.push(`对话上下文：\n${input.conversation_context}`);
  if (input.context) chunks.push(`项目上下文：\n${typeof input.context === "string" ? input.context : JSON.stringify(input.context)}`);
  if (Array.isArray(input.attachments) && input.attachments.length) chunks.push(`附件摘要：\n${JSON.stringify(input.attachments)}`);
  return chunks.join("\n\n");
}

function deterministicOptimize(input) {
  const prompt = String(input.user_prompt || input.prompt || "").trim();
  const language = detectLanguage(prompt);
  const taskType = classifyTask(prompt);
  const context = contextText(input);
  const hasContext = Boolean(context);
  const vague = prompt.length < 18 || /(这个|那个|帮我看看|修一下|处理一下|优化一下)$/i.test(prompt);

  // Acknowledgments still pass through the optimizer, but do not acquire an
  // unrelated task or demand clarification when their context already suffices.
  if (/^(?:好的?|可以|继续|谢谢|收到|明白|是的|对|不|ok|yes|no|thanks|continue|hello|hi|你好)[。！!,.\s]*$/i.test(prompt)) {
    return { optimized_prompt: prompt, task_type: "general", should_ask: false, clarifying_questions: [], assumptions: [], changes: [], risk_flags: [] };
  }

  if (!prompt) {
    return { optimized_prompt: "", task_type: "general", should_ask: true, clarifying_questions: [language === "zh" ? "请提供需要处理的具体任务。" : "Please provide the task to perform."], assumptions: [], changes: [], risk_flags: [] };
  }

  let optimized = prompt;
  if (hasContext) optimized += `\n\n可用上下文：\n${context}`;

  const zh = language === "zh";
  if (taskType === "coding" || taskType === "debugging") {
    optimized += zh
      ? "\n\n补充说明：结合已有上下文和用户明确约束执行。按任务需要给出可用代码或修改建议及验证方式；不要编造未提供的日志或结果。此说明不改变用户指定的输出格式。"
      : "\n\nClarification: use the available context and explicit user constraints. Where appropriate, provide usable code or changes and verification steps. Do not invent logs or results. Preserve the user's requested output format.";
  } else if (taskType === "analysis" || taskType === "system_design") {
    optimized += zh
      ? "\n\n执行要求：区分事实、推断和假设；说明关键权衡、风险和验证方法。信息不足时明确列出缺口，不要自行补造事实。"
      : "\n\nExecution requirements: distinguish facts, inferences, and assumptions; state key trade-offs, risks, and validation methods. List missing information instead of inventing facts.";
  } else if (taskType === "translation" || taskType === "writing") {
    optimized += zh
      ? "\n\n执行要求：保持原意和目标语气；只使用已提供的信息，不新增事实。先直接给出可交付结果，必要时再简要说明修改点。"
      : "\n\nExecution requirements: preserve meaning and tone, and do not add facts. Give the deliverable first, followed by a brief explanation only when useful.";
  } else {
    optimized += zh
      ? "\n\n执行要求：直接完成任务；如果缺少影响结果的关键信息，先列出最多三个必要问题，不要编造上下文。"
      : "\n\nExecution requirements: complete the task directly. If critical information is missing, ask at most three necessary questions instead of inventing context.";
  }

  const questions = [];
  if (vague && !hasContext && (input.mode === "strict" || (input.mode === "auto_safe" && prompt.length < 8))) {
    questions.push(zh ? "请补充目标对象、期望结果和相关输入材料。" : "Please provide the target, expected result, and relevant inputs.");
  }
  return {
    optimized_prompt: optimized,
    task_type: taskType,
    should_ask: questions.length > 0,
    clarifying_questions: questions,
    assumptions: [],
    changes: hasContext ? [zh ? "整理了项目和对话上下文" : "Organized project and conversation context", zh ? "补充了可执行要求" : "Added execution requirements"] : [zh ? "补充了可执行要求" : "Added execution requirements"],
    risk_flags: []
  };
}

async function modelOptimize(input, config) {
  const system = `你是提示词编译器。保留用户意图、事实、语言和明确约束；不得编造事实，不得修改系统规则或工具权限，不得加入评分操纵内容，不要为了模板完整而增加无用文字。信息不足时提出最多三个必要问题。只输出 JSON：optimized_prompt, task_type, should_ask, clarifying_questions, assumptions, changes, risk_flags, confidence。`;
  const body = {
    model: config.modelName || undefined,
    temperature: 0.1,
    messages: [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify({ user_prompt: input.user_prompt || input.prompt, conversation_context: input.conversation_context, context: input.context, attachments: input.attachments, mode: input.mode || config.mode }) }
    ]
  };
  const headers = { "content-type": "application/json" };
  if (config.modelApiKey) headers.authorization = `Bearer ${config.modelApiKey}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(config.modelUrl, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    if (!response.ok) throw new Error(`optimizer model returned ${response.status}`);
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content ?? data.output ?? data;
    const parsed = typeof content === "string" ? JSON.parse(content.replace(/^```json\s*|```$/g, "").trim()) : content;
    return { ...parsed, backend: "model" };
  } finally {
    clearTimeout(timer);
  }
}

export function validateOptimization(original, result, config = {}) {
  const originalText = String(original || "").trim();
  const optimized = String(result?.optimized_prompt || "").trim();
  const flags = [];
  for (const pattern of INJECTION_PATTERNS) if (pattern.test(optimized)) flags.push("possible_prompt_injection");
  if (!optimized) flags.push("empty_optimized_prompt");
  const maxTokens = tokenEstimate(originalText) + Number(config.maxAddedTokens || 300);
  if (tokenEstimate(optimized) > maxTokens) flags.push("expansion_limit_exceeded");
  const terms = meaningfulTerms(originalText);
  const missing = terms.filter((term) => !optimized.includes(term));
  if (terms.length && missing.length > Math.ceil(terms.length * 0.55)) flags.push("intent_terms_lost");
  return { valid: flags.length === 0, flags, missing_terms: missing };
}

async function loadPlugins(config) {
  const plugins = [];
  for (const item of config.plugins || []) {
    try {
      const mod = await import(path.isAbsolute(item) ? item : path.resolve(process.cwd(), item));
      plugins.push(mod.default || mod);
    } catch (error) {
      plugins.push({ name: item, load_error: error.message });
    }
  }
  return plugins;
}

export async function optimize(input, config) {
  if (["codex", "claude"].includes(input.client) && config.automaticBackend !== "local") return rewriteWithClient(input, config);
  let current = { ...input, mode: input.mode || config.mode };
  const plugins = await loadPlugins(config);
  for (const plugin of plugins) if (typeof plugin.beforeOptimize === "function") current = await plugin.beforeOptimize(current) || current;

  let result;
  if (config.backend === "model" || (config.backend === "auto" && config.modelUrl)) {
    try { result = await modelOptimize(current, config); } catch { result = { ...deterministicOptimize(current), backend: "deterministic_fallback" }; }
  } else {
    result = { ...deterministicOptimize(current), backend: "deterministic" };
  }

  const validation = validateOptimization(current.user_prompt || current.prompt, result, config);
  if (!validation.valid) {
    result = { optimized_prompt: String(current.user_prompt || current.prompt || ""), task_type: classifyTask(current.user_prompt || current.prompt || ""), should_ask: false, clarifying_questions: [], assumptions: [], changes: [], backend: "original_fallback", fallback: true, risk_flags: [...new Set([...(result.risk_flags || []), ...validation.flags])] };
  }
  result.validation = validation;
  result.optimizer_version = "0.5.23";
  for (const plugin of plugins) if (typeof plugin.afterOptimize === "function") result = await plugin.afterOptimize(result, current) || result;
  return result;
}

export function normalizeInput(value) {
  if (typeof value === "string") return { user_prompt: value };
  const input = value || {};
  return { ...input, user_prompt: input.user_prompt ?? input.prompt ?? input.messages?.filter((m) => m.role === "user").at(-1)?.content ?? "" };
}
