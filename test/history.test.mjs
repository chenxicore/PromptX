import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAudit } from "../src/audit.mjs";
import { historyFile, recentSubmissions, refreshHistory } from "../src/recent-history.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { auditPath: path.join(dir, "audit.jsonl") };
}
function event(n) {
  return { client: "codex", type: "gateway_submission", delivery: "replace_input", original_prompt: String(n), optimized_prompt: "结果" + n, result: { validation: { valid: true } } };
}

test("review details are flat strings and older entries stay readable", t => {
  const { auditPath } = fixture(t);
  writeAudit({ auditPath }, event(1));
  const item = event(2);
  Object.assign(item.result, { task_type: "调试", level: "标准", checks: { 上下文: "待补充" },
    changes: ["说明排查目标"], clarifying_questions: ["有没有日志？"] });
  writeAudit({ auditPath }, item);
  const [current, old] = recentSubmissions(auditPath);
  assert.equal(current.check_上下文, "待补充");
  assert.equal(current.improvements, "说明排查目标");
  assert.equal(current.missing, "有没有日志？");
  assert.equal(current.level, "标准");
  assert.ok(Object.values(current).every(v => typeof v === "string"));
  assert.equal(old.level, undefined);
});

test("rolling window keeps 10 successful automatic submissions across clients without changing audit", t => {
  const config = fixture(t);
  for (let i = 1; i <= 11; i++) writeAudit(config, event(i));
  writeAudit(config, { ...event(12), type: "automatic_submission", client: "pi" });
  writeAudit(config, { ...event(13), type: "automatic_submission", delivery: "additional_context", client: "claude" });
  writeAudit(config, { ...event(14), type: "gateway_delivery" });
  writeAudit(config, { ...event(15), result: { fallback: true } });
  writeAudit(config, { ...event(16), delivery: "blocked" });
  writeAudit(config, { ...event(17), type: "optimize" });
  const audit = fs.readFileSync(config.auditPath, "utf8");
  assert.equal(audit.trim().split("\n").length, 17);
  const snapshot = JSON.parse(fs.readFileSync(historyFile(config.auditPath)));
  assert.deepEqual(snapshot, recentSubmissions(config.auditPath));
  assert.deepEqual(snapshot.map(x => x.original_prompt), Array.from({ length: 10 }, (_, n) => String(13 - n)));
  assert.equal(snapshot[0].client, "claude");
  assert.equal(snapshot[1].client, "pi");
  assert.ok(!("result" in snapshot[0]));
  refreshHistory(config.auditPath);
  assert.equal(fs.readFileSync(config.auditPath, "utf8"), audit);
});

test("backfill handles empty, incomplete and long UTF-8 audit entries", t => {
  const { auditPath } = fixture(t);
  assert.deepEqual(recentSubmissions(auditPath), []);
  const large = { ...event(1), original_prompt: "😀多行\n测试".repeat(30000) };
  fs.writeFileSync(auditPath, JSON.stringify(large) + "\r\n{\r\n" + JSON.stringify(event(2)) + "\n{");
  refreshHistory(auditPath);
  const snapshot = JSON.parse(fs.readFileSync(historyFile(auditPath)));
  assert.equal(snapshot.length, 2);
  assert.equal(snapshot[1].original_prompt, large.original_prompt);
});
