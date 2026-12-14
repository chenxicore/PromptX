import { createHash } from "node:crypto";
import { compactConversation, textContent } from "./conversation.mjs";
import { isHostControlReply } from "./hook-service.mjs";

export function digest(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

function internalText(text) {
  return isHostControlReply(text) || /^\s*(?:<environment_context>|<turn_aborted>|<subagent_notification>|# AGENTS\.md instructions for |<permissions instructions>)/.test(text);
}

function userText(message) {
  if (message?.role !== "user") return "";
  // textContent reads only top-level text, leaving nested tool output intact.
  const text = textContent(message.content);
  return text.trim() && !internalText(text) ? text : "";
}

function toolActivity(message) {
  return message?.role === "tool" || ["function_call", "function_call_output", "computer_call", "computer_call_output"].includes(message?.type) ||
    (Array.isArray(message?.content) && message.content.some(block => ["tool_use", "tool_result"].includes(block.type))) ||
    (message?.role === "user" && internalText(textContent(message.content)));
}

function replaceContent(message, replacement) {
  if (typeof message.content === "string") return { ...message, content: replacement };
  let inserted = false;
  const content = message.content.flatMap(block => {
    if (!["text", "input_text", "output_text"].includes(block.type)) return [block];
    if (inserted) return [];
    inserted = true;
    return [{ ...block, text: replacement }];
  });
  if (!inserted) throw new Error("No replaceable user text");
  return { ...message, content };
}

export class ReplacementStore {
  constructor(options = {}) {
    this.entries = new Map((options.entries || []).map(([key, result, turnKey]) => [key, { result, turnKey }]));
    this.turns = new Map();
    for (const [key, entry] of this.entries) if (entry.turnKey) this.turns.set(entry.turnKey, key);
    this.inflight = new Map();
    this.maxEntries = options.maxEntries || 1000;
    this.persist = options.persist || (() => {});
  }
  get(key) { return this.entries.get(key)?.result; }
  getTurn(turnKey) { return this.get(this.turns.get(turnKey)); }
  async once(key, compute, turnKey) {
    if (this.entries.has(key)) return this.get(key);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const promise = (async () => {
      const result = await compute();
      if (result?.fallback || typeof result?.optimized_prompt !== "string" || result.validation?.valid !== true) {
        const error = new Error("Prompt rewrite failed; task request was blocked");
        error.code = result?.fallback_reason || "rewrite_validation_failed";
        error.result = result;
        throw error;
      }
      const next = new Map(this.entries);
      next.set(key, { result, turnKey });
      const oldest = next.keys().next().value;
      if (next.size > this.maxEntries) next.delete(oldest);
      this.persist(Array.from(next, ([id, entry]) => [id, entry.result, entry.turnKey]));
      const expired = this.entries.get(oldest)?.turnKey;
      if (!next.has(oldest) && this.turns.get(expired) === oldest) this.turns.delete(expired);
      this.entries = next;
      if (turnKey) this.turns.set(turnKey, key);
      return result;
    })();
    this.inflight.set(key, promise);
    try { return await promise; } finally { this.inflight.delete(key); }
  }
}

export async function replaceModelRequest(body, options) {
  let field = Array.isArray(body.input) || typeof body.input === "string" ? "input" : Array.isArray(body.messages) ? "messages" : undefined;
  if (!field) {
    if (options.cachedOnly) return { body, changed: false };
    const error = new Error("Unsupported model input shape; request blocked"); error.code = "unsupported_model_input"; throw error;
  }
  const stringInput = typeof body[field] === "string";
  const messages = stringInput ? [{ role: "user", content: body[field] }] : body[field];
  let humanOrdinal = 0;
  const candidates = messages.flatMap((message, index) => {
    const text = userText(message);
    if (!text) return [];
    // Prefix excludes tool output, system instructions, credentials and images.
    const prior = messages.slice(0, index).filter(item => item?.role === "user" ? userText(item) :
      item?.role === "assistant" && textContent(item.content).trim())
      .map(item => ({ role: item.role, content: textContent(item.content) }));
    const ordinal = humanOrdinal++;
    const identity = {
      schema: 2, route: options.routeId, session: options.sessionKey, model: body.model,
      previousResponse: body.previous_response_id, ordinal, prior, original: text
    };
    return [{ index, text, key: digest(identity), turnKey: digest({ ...identity, model: null }), prior }];
  });
  if (!candidates.length) return { body, changed: false, control: true };
  const latest = candidates.at(-1);
  const continuation = messages.slice(latest.index + 1).some(toolActivity);
  // Model switches during tool use must keep the rewrite already sent for this turn.
  function lookup(candidate) {
    return options.store.get(candidate.key) ||
      ((candidate !== latest || continuation || options.cachedOnly) && options.store.getTurn(candidate.turnKey));
  }
  let result = lookup(latest);
  let newlyOptimized = false;
  if (!result && !continuation && !options.cachedOnly) {
    result = await options.store.once(latest.key, () => options.rewrite({
      client: options.client, model: body.model, user_prompt: latest.text,
      messages: compactConversation(latest.prior), contextSource: "outgoing_request"
    }), latest.turnKey);
    newlyOptimized = true;
  }
  if (!result && continuation && !options.cachedOnly) {
    const error = new Error("Unknown active turn; refusing to forward an unprocessed task input"); error.code = "untracked_tool_continuation"; throw error;
  }
  const output = [...messages];
  let bodyChanged = false;
  for (const candidate of candidates) {
    const cached = lookup(candidate);
    if (cached && cached.optimized_prompt !== candidate.text) {
      output[candidate.index] = replaceContent(messages[candidate.index], cached.optimized_prompt);
      bodyChanged = true;
    }
  }
  return {
    body: { ...body, [field]: stringInput ? output[0].content : output }, changed: bodyChanged,
    original_prompt: latest.text, optimized_prompt: result?.optimized_prompt,
    result, newlyOptimized, cache_key: latest.key
  };
}
