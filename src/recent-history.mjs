import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isCodexCompaction } from "./codex-compaction.mjs";

const LIMIT = 10;
const CHUNK = 65536;

export function historyFile(auditPath) {
  const { dir, name } = path.parse(auditPath);
  return path.join(dir, name + ".recent-10.json");
}

export function isSubmission(event) {
  return ["gateway_submission", "automatic_submission"].includes(event?.type) &&
    ["replace_input", "additional_context"].includes(event.delivery) &&
    !event.result?.fallback && event.result?.validation?.valid !== false &&
    typeof event.original_prompt === "string" && event.original_prompt.trim().length > 0 &&
    !isCodexCompaction(event.client, event.original_prompt) &&
    typeof event.optimized_prompt === "string" && event.optimized_prompt.trim().length > 0;
}

// Split on bytes so a UTF-8 character crossing a chunk boundary stays intact.
function* reverseLines(fd, length, floor = 0) {
  let fragments = [];
  while (length > floor) {
    const size = Math.min(CHUNK, length - floor);
    length -= size;
    const buffer = Buffer.alloc(size);
    if (fs.readSync(fd, buffer, 0, size, length) !== size) throw new Error("audit_changed");
    let end = size;
    for (let i = size - 1; i >= 0; i--) {
      if (buffer[i] !== 10) continue;
      fragments.push(buffer.subarray(i + 1, end));
      yield Buffer.concat(fragments.reverse()).toString("utf8");
      fragments = [];
      end = i;
    }
    fragments.push(buffer.subarray(0, end));
  }
  if (!floor) yield Buffer.concat(fragments.reverse()).toString("utf8").replace(/^\uFEFF/, "");
}

// Pi edits inside its extension. Only return timestamps for completed attempts.
export function recentPiActivity(file, since, now) {
  if (!file) return {};
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const trace = {};
    for (const line of reverseLines(fd, size, Math.max(0, size - 1024 * 1024))) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const at = Date.parse(row?.timestamp);
      if (!Number.isFinite(at) || at > now || at < since) continue;
      if (row.client !== "pi" || row.type !== "automatic_submission") continue;
      const key = row.delivery === "blocked" ? "blocked" :
        row.delivery === "replace_input" && isSubmission(row)
          ? (row.original_prompt === row.optimized_prompt ? "kept" : "edited") : null;
      if (key) trace[key] = Math.max(trace[key] || 0, at);
    }
    return trace;
  } catch (error) {
    return error.code === "ENOENT" ? {} : null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function reviewSummary(result) {
  if (!result?.level && !Object.keys(result?.checks || {}).length) return {};
  const brief = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
  const lines = list => Array.isArray(list) ? list.slice(0, 3).map(x => brief(x, 180)).filter(Boolean).join("\n") : "";
  // Flat strings keep older desktop builds able to read the rolling file.
  return { task: brief(result.task_type, 24), level: brief(result.level, 4),
    improvements: lines(result.changes), missing: lines(result.clarifying_questions),
    ...Object.fromEntries(Object.entries(result.checks || {}).map(([key, value]) => ["check_" + key, brief(value, 8)])) };
}

export function recentSubmissions(auditPath) {
  if (!fs.existsSync(auditPath)) return [];
  const fd = fs.openSync(auditPath, "r");
  const items = [];
  try {
    for (const line of reverseLines(fd, fs.fstatSync(fd).size)) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!isSubmission(event)) continue;
      const { timestamp, client, delivery, original_prompt, optimized_prompt } = event;
      items.push({ timestamp, client, delivery, original_prompt, optimized_prompt, ...reviewSummary(event.result) });
      if (items.length === LIMIT) break;
    }
  } finally { fs.closeSync(fd); }
  return items;
}

// The append-only audit remains authoritative, even when two clients finish together.
export function refreshHistory(auditPath) {
  if (!auditPath || !fs.existsSync(auditPath)) return;
  const target = historyFile(auditPath);
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const size = fs.statSync(auditPath).size;
      const items = recentSubmissions(auditPath);
      fs.writeFileSync(temp, JSON.stringify(items, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(temp, target);
      if (fs.statSync(auditPath).size === size) break;
    }
  } catch {
    console.error("[promptx] recent history update failed");
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* History never blocks a submission. */ }
  }
}
