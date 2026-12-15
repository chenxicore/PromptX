import { createHash } from "node:crypto";
import { compactConversation, textContent } from "./conversation.mjs";
import { isHostControlReply } from "./hook-service.mjs";
import { isCodexCompaction } from "./codex-compaction.mjs";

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

// Keep host reminders in the task request only. Work in offsets into the
// original text so even inline reminders and attachment labels survive edits.
export function editableText(text, client) {
  const { start, end } = attachmentRange(text, client);
  const ranges = [];
  let cursor = start;
  const fragment = text.slice(start, end);
  for (const match of fragment.matchAll(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi)) {
    ranges.push([cursor, start + match.index]);
    cursor = start + match.index + match[0].length;
  }
  ranges.push([cursor, end]);
  const spans = [];
  for (const [a, b] of ranges) {
    const section = text.slice(a, b);
    if (!section.trim()) continue;
    if (/<\/?system-reminder\b/i.test(section)) return { prompt: "", spans: [] };
    spans.push([a + section.length - section.trimStart().length, a + section.trimEnd().length]);
  }
  const prompt = spans.map(([a, b]) => text.slice(a, b)).join("\n");
  return { prompt, spans };
}

export function cleanedPrompt(text, client) {
  if (!text || internalText(text) || isCodexCompaction(client, text)) return "";
  return editableText(text, client).prompt;
}

// Keep host-supplied file names and image labels out of the model's editing span.
function attachmentRange(text, client) {
  const full = { start: 0, end: text.length, prompt: text };

  if (client !== "codex" || !/^\s*# Files mentioned by the user:[ \t]*\r?\n/.test(text)) return full;
  const marker = /^## My request:[ \t]*\r?\n/m.exec(text);
  if (!marker) return full;
  const start = marker.index + marker[0].length;
  const rest = text.slice(start);
  const trailer = /(?:<image name=\[Image #\d+\] path="[^"\r\n]*">\s*<\/image>\s*)+$/u.exec(rest);
  const prompt = rest.slice(0, trailer?.index ?? rest.length).trimEnd();
  return { start, end: start + prompt.length, prompt };
}

export function renderText(value, spans, replacement) {
  let result = "", cursor = 0;
  for (const [start, end] of spans) {
    result += value.slice(cursor, start) + replacement;
    replacement = "";
    cursor = end;
  }
  return result + value.slice(cursor);
}

function replaceContent(message, replacement, range) {
  if (typeof message.content === "string") {
    return { ...message, content: renderText(message.content, range.spans, replacement) };
  }
  let offset = 0;
  const content = message.content.flatMap(block => {
    if (!["text", "input_text", "output_text"].includes(block.type)) return [block];
    const value = block.text || "";
    const spans = range.spans.map(([a,b]) => [Math.max(0, a-offset), Math.min(value.length, b-offset)]).filter(([a,b]) => a < b);
    offset += value.length + 1;
    if (!spans.length) return [block];
    const text = renderText(value, spans, replacement);
    replacement = "";
    return text.trim() ? [{ ...block, text }] : [];
  });
  return { ...message, content };
}

export class ReplacementStore {
  constructor(options = {}) {
    this.entries = new Map((options.entries || []).map(([key, result, turnKey]) => [key, { result, turnKey }]));
    this.turns = new Map();
    for (const [key, entry] of this.entries) if (entry.turnKey) this.turns.set(entry.turnKey, key);
    this.inflight = new Map();
    this.recent = new Map();
    this.maxEntries = options.maxEntries || 1000;
    this.persist = options.persist || (() => {});
  }
  get(key) { return this.entries.get(key)?.result; }
  getTurn(turnKey) { return this.get(this.turns.get(turnKey)); }
  async once(key, compute, turnKey) {
    if (this.entries.has(key)) return this.get(key);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const recent = this.recent.get(key);
    if (recent && recent.expires > Date.now()) return recent.promise;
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
    try { return await promise; } finally {
      this.inflight.delete(key);
      // Host retries share the completed workflow, even if validation failed.
      // A new submit event always gets its own key. Never persist failures.
      this.recent.set(key, { promise, expires: Date.now() + 120000 });
      if (this.recent.size > 256) this.recent.delete(this.recent.keys().next().value);
    }
  }
}

export async function replaceModelRequest(body, options) {
  const unchanged = { body, changed: false, control: true };
  const field = Array.isArray(body?.input) || typeof body?.input === "string" ? "input" : Array.isArray(body?.messages) ? "messages" : null;
  if (!field) return unchanged;
  const stringInput = typeof body[field] === "string";
  const messages = stringInput ? [{ role: "user", content: body[field] }] : body[field];
  const history = [], candidates = [];
  const scope = { route: options.routeId, session: options.sessionKey, client: options.client };
  let prefix = digest(scope);
  let lastContent = -1;
  for (const [index, item] of messages.entries()) {
    if (!item || typeof item !== "object" || (Array.isArray(item.content) &&
      item.content.some(block => !block || typeof block !== "object" ||
        (["text", "input_text", "output_text"].includes(block.type) && typeof block.text !== "string")))) return unchanged;
    // Claude appends system routing metadata after its last user message.
    if (item?.role === "system" || item?.role === "developer") continue;
    lastContent = index;
    if (item?.role === "assistant") {
      const content = cleanedPrompt(textContent(item.content), options.client);
      if (content) {
        history.push({ role: "assistant", content });
        prefix = digest([prefix, "assistant", content]);
      }
      continue;
    }
    if (item.type && item.type !== "message") continue;
    const original = userText(item);
    if (!original || isCodexCompaction(options.client, original)) continue;
    const range = editableText(original, options.client);
    if (!range.prompt || internalText(range.prompt) || isCodexCompaction(options.client, range.prompt)) continue;
    const turnKey = digest([prefix, "user", range.prompt]);
    candidates.push({ index, original, text: range.prompt, range, turnKey, priorLength: history.length });
    history.push({ role: "user", content: range.prompt });
    prefix = turnKey;
  }
  if (!candidates.length) return unchanged;
  const latest = candidates.at(-1);
  let event;
  if (!options.cachedOnly && latest.index === lastContent && options.confirm) {
    try { event = await options.confirm(latest); } catch { return unchanged; }
  }
  let result, newlyOptimized = false;
  if (event) {
    const key = digest([scope, event, latest.text]);
    result = await options.store.once(key, () => {
      newlyOptimized = true;
      return options.rewrite({
        client: options.client, model: body.model, user_prompt: latest.text,
        messages: compactConversation(history.slice(0, latest.priorLength)), contextSource: "outgoing_request"
      });
    }, latest.turnKey);
  } else if (latest.index === lastContent && !options.cachedOnly) {
    return unchanged;
  }
  const output = [...messages];
  let changed = false;
  for (const candidate of candidates) {
    const cached = candidate === latest && result ? result : options.store.getTurn(candidate.turnKey);
    if (cached && cached.optimized_prompt !== candidate.text) {
      output[candidate.index] = replaceContent(messages[candidate.index], cached.optimized_prompt, candidate.range);
      changed = true;
    }
  }
  return {
    body: changed ? { ...body, [field]: stringInput ? output[0].content : output } : body, changed,
    original_prompt: latest.text, optimized_prompt: result?.optimized_prompt, result, newlyOptimized
  };
}
