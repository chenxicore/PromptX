import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { findCodexTranscript, textContent } from "./conversation.mjs";
import { cleanedPrompt } from "./request-replacement.mjs";

const TTL = 120000;
const token = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hash = text => createHash("sha256").update(text.trim().replaceAll("\r\n", "\n")).digest("hex");
function json(value) {
  try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return null; }
}

// Claude's hook sends no text or transcript, only short-lived evidence of a submission.
export function claudeEvent(event) {
  if (event?.hook_event_name !== "UserPromptSubmit" || !token(event.session_id) ||
      !token(event.prompt_id) || typeof event.prompt !== "string" || !event.prompt.trim()) return;
  const prompt = cleanedPrompt(event.prompt, "claude");
  if (prompt) return { session: event.session_id, id: event.prompt_id, fingerprint: hash(prompt) };
}

export class SubmissionEvents {
  constructor() { this.pending = new Map(); }
  hasUnclaimed() {
    for (const event of this.pending.values()) {
      if (!event.turn && event.expires > Date.now()) return true;
    }
    return false;
  }
  record(event) {
    if (!token(event?.session) || !token(event.id) || !/^[a-f0-9]{64}$/.test(event.fingerprint)) return false;
    const key = event.session + ":" + event.id;
    if (!this.pending.has(key)) this.pending.set(key, {
      session: event.session, id: event.id, fingerprint: event.fingerprint, expires: Date.now() + TTL
    });
    if (this.pending.size > 256) this.pending.delete(this.pending.keys().next().value);
    return true;
  }
  claim(session, candidate) {
    for (const [key, event] of [...this.pending].reverse()) {
      if (event.expires < Date.now()) { this.pending.delete(key); continue; }
      if (event.session !== session) continue;
      if (hash(candidate.text) !== event.fingerprint) continue;
      if (event.turn && event.turn !== candidate.turnKey) return;
      event.turn = candidate.turnKey;
      return event.id;
    }
  }
}

// Check only a bounded tail of the matching local rollout. A turn or user role
// alone is insufficient: compactions and background work also carry both.
function codexEvent(meta, candidate, home) {
  if (meta?.request_kind !== "turn" || meta.agent_name !== "/root" ||
      !token(meta.turn_id) || !token(meta.thread_id) ||
      (meta.root_turn_id && meta.root_turn_id !== meta.turn_id)) return;
  try {
    const file = findCodexTranscript(meta.thread_id, home || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
    if (!file) return;
    const fd = fs.openSync(file, "r");
    let tail;
    try {
      const size = fs.fstatSync(fd).size;
      const bytes = Buffer.alloc(Math.min(size, 1024 * 1024));
      fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
      tail = bytes.toString("utf8").split("\n").reverse();
    } finally { fs.closeSync(fd); }
    let id;
    for (const line of tail) {
      if (!line.trim()) continue;
      const row = json(line);
      if (!row || row.type === "compacted") return;
      const p = row.payload;
      if (row.type === "response_item" && !id && !["user", "system", "developer"].includes(p?.role)) return;
      if (row.type !== "event_msg") continue;
      if (["task_complete", "turn_aborted"].includes(p.type)) return;
      if (p.type === "task_started") {
        if (p.turn_id === meta.turn_id && ["composer", "exec"].includes(p.turn_attribution?.turn_trigger)) return id;
        return;
      }
      if (p.type !== "item_completed" || id) continue;
      if (p.item?.type !== "UserMessage" || p.turn_id !== meta.turn_id || p.thread_id !== meta.thread_id) return;
      if (Math.abs(Date.now() - Date.parse(row.timestamp)) > TTL || !Number.isFinite(Date.parse(row.timestamp))) return;
      const message = cleanedPrompt(textContent(p.item.content), "codex");
      if (!message || hash(candidate.text) !== hash(message)) return;
      id = meta.turn_id + ":" + (p.item.id || "");
    }
  } catch { return; }
}

export function submissionContext({ client, headers, body }, events, home) {
  if (client === "claude") {
    const sessionKey = headers["x-claude-code-session-id"] || json(body?.metadata?.user_id)?.session_id;
    return { sessionKey, confirm: candidate => events.claim(sessionKey, candidate) };
  }
  const meta = json(headers["x-codex-turn-metadata"] || body?.client_metadata?.["x-codex-turn-metadata"]);
  const sessionKey = meta?.thread_id || headers["thread-id"] || headers.session_id || headers["x-session-id"] || body?.prompt_cache_key;
  return { sessionKey, confirm: candidate => client === "codex" ? codexEvent(meta, candidate, home) : undefined };
}
