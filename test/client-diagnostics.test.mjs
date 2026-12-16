import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createGateway } from "../src/gateway-server.mjs";
import { autoStatus, installClaudeEvent } from "../src/auto-install.mjs";
import { claudeEvent } from "../src/submission-events.mjs";
import { diagnosticReport } from "../src/client-diagnostics.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { home: dir, claudeHome: dir, codexHome: dir, piHome: dir,
    configPath: path.join(dir, "config.json"), executable: path.join(dir, "promptx.exe") };
  const state = { enabled: true, token: "private-token", port: 18789, clients: {}, routes: {}, executable: options.executable };
  for (const name of ["codex", "claude"]) {
    const file = path.join(dir, name === "codex" ? "config.toml" : "settings.json");
    const localBase = "http://127.0.0.1:18789/private-token/" + name;
    state.clients[name] = { file, localBase, providerName: "custom" };
    state.routes[name] = { upstream: "https://secret.example" };
    fs.writeFileSync(file, name === "codex" ? '[model_providers.custom]\nbase_url="' + localBase + '"' :
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: localBase, API_KEY: "private-key" } }));
  }
  fs.writeFileSync(path.join(dir, "gateway.json"), JSON.stringify(state));
  installClaudeEvent(options);
  const now = Date.now();
  const report = (claude = {}, overrides = {}) => diagnosticReport(autoStatus(options), state, {
    health: { enabled: true, version: "0.5.25" }, now, live: { activity: { codex: { edited: now }, claude } }, ...overrides
  });
  return { state, now, report };
}

test("diagnostics separate runtime evidence from config and never copy local values", t => {
  const { state, now, report } = fixture(t);
  assert.equal(report().codexStatus, "已改写");
  assert.equal(report().claudeStatus, "等待验证");
  assert.equal(report({ request: now }).claudeStatus, "未见输入事件");
  assert.equal(report({ missingPromptId: now }).claudeStatus, "输入事件缺少标识");
  assert.equal(report({ hook: now }).claudeStatus, "仅收到输入事件");
  assert.equal(report({ hook: now, request: now, unmatched: now }).claudeStatus, "输入未匹配");
  assert.equal(report({ edited: now - 200, request: now }, { since: now - 100 }).claudeStatus, "未见输入事件");
  assert.equal(report({ edited: now - 200, request: now, secret: now }, { since: now - 100 }).claudeEvidence, "请求");
  assert.equal(report({ kept: now, accepted: now }).claudeStatus, "已优化 · 保留原文");
  assert.equal(report({ edited: now, rejected: now }).claudeStatus, "上游请求异常");
  assert.equal(report({ blocked: now }).claudeStatus, "请求被拦截");
  assert.equal(report({ request: now - 301000 }).claudeStatus, "等待验证");
  assert.equal(report({}, { live: undefined }).claudeStatus, "仅配置匹配");
  assert.match(report({}, { health: undefined, live: undefined }).action, /连接/);
  assert.doesNotMatch(JSON.stringify(report()), /private|secret|https?|promptx-check-|settings\.json/i);
  state.clientEnabled = { claude: false };
  assert.equal(report().claudeStatus, "客户端已关闭");
  state.clientEnabled.claude = true;
  state.pendingEnable = ["claude"];
  assert.equal(report().claudeStatus, "接入待完成");
});

test("client grid distinguishes hooks, task responses, disabled clients and old data", t => {
  const { report, now, state } = fixture(t);
  const r = report({ request: now, unmatched: now, matched: now - 360000 });
  assert.equal(r.claudeRequest, "已收到");
  assert.equal(r.claudeInput, "未见钩子");
  assert.equal(r.claudeAt, String(now));
  assert.equal(r.codexRewrite, "已改写");
  assert.equal(r.codexResponse, "未观察到");
  assert.equal(report({ edited: now, rejected: now }).claudeResponse, "响应异常");
  assert.equal(report({ blocked: now, accepted: now - 100 }).claudeResponse, "未观察到");
  assert.equal(report({}, { live: undefined }).codexRequest, "暂无数据");
  state.clientEnabled = { pi: false };
  assert.equal(report().piSetup, "已关闭");
});

test("Pi shows recent extension results without leaking text or claiming upstream delivery", t => {
  const { report, now, state } = fixture(t);
  const dir = path.dirname(state.clients.claude.file);
  fs.mkdirSync(path.join(dir, "extensions"));
  fs.writeFileSync(path.join(dir, "extensions", "promptx-auto.ts"), "");
  const file = state.auditPath = path.join(dir, "audit.jsonl");
  const event = { client: "pi", timestamp: new Date(now - 95).toISOString(), type: "automatic_submission",
    delivery: "replace_input", original_prompt: "secret user message", optimized_prompt: "secret user message" };
  const append = patch => fs.appendFileSync(file, JSON.stringify({ ...event, ...patch }) + "\n");
  append({ timestamp: new Date(now - 310000).toISOString() });
  append({ client: "codex" });
  assert.equal(report().piStatus, "等待验证");
  append({});
  const r = report();
  assert.equal(r.piSetup, "扩展已安装");
  assert.equal(r.piRewrite, "保留原文");
  assert.equal(r.piResponse, "由 Pi 发送");
  assert.equal(r.piAt, String(now - 95));
  assert.equal(report({}, { auditPath: path.join(dir, "other.jsonl") }).piRewrite, "保留原文");
  assert.equal(r.claudeStatus, "等待验证");
  assert.doesNotMatch(JSON.stringify(r), /secret|private|audit\.jsonl/);
  append({ optimized_prompt: "modified", timestamp: new Date(now - 20).toISOString() });
  assert.equal(report().piRewrite, "已改写");
  append({ delivery: "blocked", timestamp: new Date(now).toISOString() });
  fs.appendFileSync(file, '{"partial":');
  assert.equal(report().piRewrite, "已拦截");
});

test("endpoint, missing hook, disabled hook and unreadable settings have distinct messages", t => {
  const { state, report } = fixture(t);
  const file = state.clients.claude.file;
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...config, disableAllHooks: true }));
  assert.equal(report().claudeStatus, "钩子已禁用");
  fs.writeFileSync(file, JSON.stringify({ env: config.env }));
  assert.equal(report().claudeStatus, "缺少输入钩子");
  fs.writeFileSync(file, "{}");
  assert.equal(report().claudeStatus, "地址未匹配");
  fs.writeFileSync(file, "{");
  assert.equal(report().claudeStatus, "配置无法读取");
  assert.equal(report().codexStatus, "已改写");
});

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("diagnosis observes a real gateway without modifying requests or leaking input", async t => {
  const { state, report } = fixture(t);
  const received = [];
  state.routes.claude.upstream = await listen(t, http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body).messages[0].content);
    res.end("{}");
  }));
  const base = await listen(t, createGateway(state, { rewrite: async () =>
    ({ optimized_prompt: "private-edit", validation: { valid: true } }) })) + "/" + state.token;
  const read = async () => (await fetch(base + "/control/diagnostics")).json();
  const post = async (route, body) => {
    const r = await fetch(base + route, { method: "POST", headers: { "x-claude-code-session-id": "private-session" }, body: JSON.stringify(body) });
    assert.equal(r.status, 200);
    return r.json();
  };
  const task = () => post("/claude/v1/messages", { messages: [{ role: "user", content: "private-prompt" }] });
  assert.deepEqual((await read()).activity, { claude: {}, codex: {} });
  await task();
  const before = await read();
  assert.equal(report({}, { live: before }).claudeStatus, "未见输入事件");
  assert.deepEqual(await post("/control/submission", { missingPromptId: true }), { recorded: false });
  assert.ok((await read()).activity.claude.missingPromptId);
  const event = claudeEvent({ hook_event_name: "UserPromptSubmit", prompt: "private-prompt", session_id: "private-session", prompt_id: "private-id" });
  await post("/control/submission", event);
  await task();
  const after = await read();
  assert.deepEqual(received, ["private-prompt", "private-edit"]);
  assert.ok(after.activity.claude.hook && after.activity.claude.matched && after.activity.claude.accepted);
  assert.equal(report({}, { live: after }).claudeStatus, "已改写");
  assert.deepEqual(after.activity.codex, {});
  assert.doesNotMatch(JSON.stringify(after), /private|secret|https?|fingerprint/);
});
