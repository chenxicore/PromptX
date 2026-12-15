import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(block => ["text", "input_text", "output_text"].includes(block.type))
    .map(block => block.text || "").join("\n");
}

export function compactConversation(messages, options = {}) {
  const maxChars = options.maxChars || 14000;
  const result = [];
  let remaining = maxChars;
  for (const message of messages.slice(-24).reverse()) {
    if (!["user", "assistant"].includes(message.role)) continue;
    let text = textContent(message.content).trim();
    if (!text || text.includes("PromptX processed this user submission automatically")) continue;
    if (text === options.currentPrompt?.trim() && result.length === 0 && message.role === "user") continue;
    text = text.slice(0, Math.min(5000, remaining));
    if (!text) break;
    result.push({ role: message.role, content: text });
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return result.reverse();
}

export function findCodexTranscript(sessionId, codexHome) {
  if (!/^[a-f0-9-]{32,36}$/i.test(sessionId || "")) return undefined;
  // A resumed desktop thread appends a segment UUID. A cached path can
  // still exist long after the client has switched to a new segment.
  const match = new RegExp(`(?:^|[-_])${sessionId}(?:_[0-9a-f-]{32,36})?\\.jsonl$`, "i");
  let newest, modified = -1;
  const pending = [path.join(codexHome, "sessions")];
  let inspected = 0;
  while (pending.length && inspected++ < 3000) {
    let entries;
    const directory = pending.pop();
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
      else if (entry.isFile() && match.test(entry.name)) {
        const file = path.join(directory, entry.name);
        try {
          const time = fs.statSync(file).mtimeMs;
          if (time > modified) { modified = time; newest = file; }
        } catch { /* A session may be archived during discovery. */ }
      }
    }
  }
  return newest;
}

export function readConversation(event, options = {}) {
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const file = event.transcript_path || (options.client === "codex" && findCodexTranscript(event.session_id, codexHome));
  if (!file) return { messages: [], source: "unavailable", warnings: ["transcript_unavailable"] };
  let records;
  try {
    const descriptor = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(descriptor).size;
      const start = Math.max(0, size - (options.maxBytes || 524288));
      const buffer = Buffer.alloc(size - start);
      fs.readSync(descriptor, buffer, 0, buffer.length, start);
      const lines = buffer.toString("utf8").split(/\r?\n/);
      if (start) lines.shift();
      records = lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    } finally { fs.closeSync(descriptor); }
  } catch { return { messages: [], source: "unavailable", warnings: ["transcript_read_failed"] }; }
  // Claude transcripts can contain multiple branches. Follow the current leaf
  // backwards instead of merging sibling conversations or subagent sessions.
  if (options.client === "claude") {
    const branch = records.filter(record => record.uuid && !record.isSidechain);
    const byId = new Map(branch.map(record => [record.uuid, record]));
    const chain = [];
    let node = branch.at(-1);
    const seen = new Set();
    while (node && !seen.has(node.uuid)) {
      seen.add(node.uuid); chain.push(node); node = byId.get(node.parentUuid);
    }
    if (chain.length) records = chain.reverse();
  }
  const messages = [];
  for (const record of records) {
    const message = record.type === "response_item" ? record.payload : record.message;
    if (message && ["user", "assistant"].includes(message.role)) {
      const text = textContent(message.content);
      if (text && text !== messages.at(-1)?.content) messages.push({ role: message.role, content: text, model: message.model });
    } else if (record.type === "event_msg" && ["user_message", "agent_message"].includes(record.payload?.type)) {
      const text = record.payload.message;
      if (text && text !== messages.at(-1)?.content) messages.push({ role: record.payload.type === "user_message" ? "user" : "assistant", content: text });
    }
  }
  const lastModel = messages.filter(message => message.role === "assistant" && message.model).at(-1)?.model;
  return { messages: compactConversation(messages, { currentPrompt: event.prompt, maxChars: options.maxChars }), source: "session_transcript", lastModel, warnings: [] };
}
