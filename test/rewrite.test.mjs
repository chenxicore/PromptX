import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { readConversation, compactConversation } from "../src/conversation.mjs";
import { acceptRewrite, prepareRewrite } from "../src/rewrite-policy.mjs";
import { resolveClientModel, callClientModel } from "../src/client-model.mjs";
import { rewriteWithClient } from "../src/rewrite-service.mjs";

const evidence = "建议为订单接口补充超时回归测试，再分析接口超时的根本原因。";
const input = { client: "codex", user_prompt: "添加吧，然后分析一下根本原因是什么造成的。", messages: [{ role: "assistant", content: evidence }] };
const valid = { optimized_prompt: "为订单接口补充超时回归测试，然后分析接口超时的根本原因。", task_type: "debugging", changes: ["根据上文明确待添加内容和待排查问题"], clarifying_questions: [], context_bindings: [{ reference: "添加", resolved: "为订单接口补充超时回归测试", evidence }], preserved_constraints: [] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-rewrite-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("editor review is optional and cannot invent an improvement or override failed validation", () => {
  const checks = { 意图清晰: "已清楚", 上下文: "已改善", 约束精确: "不适用", 语义准确: "已清楚", 可操作: "待补充" };
  const review = { ...valid, level: "深入", checks };
  const r = acceptRewrite(input, review);
  assert.deepEqual(r.checks, checks);
  assert.equal(r.level, "深入");
  assert.equal(r.optimized_prompt, valid.optimized_prompt);
  const unchanged = acceptRewrite(input, { ...review, optimized_prompt: input.user_prompt });
  assert.equal(unchanged.checks.上下文, undefined);
  assert.deepEqual(unchanged.changes, []);
  const optional = acceptRewrite(input, { ...valid, level: "100", checks: { 上下文: 95 } });
  assert.deepEqual(optional.checks, {});
  assert.equal(optional.fallback, false);
  assert.equal(acceptRewrite({ ...input, user_prompt: "30 秒" }, review).fallback, true);
});

test("rewrites references using quoted conversation evidence without retaining vague original", () => {
  const result = acceptRewrite(input, JSON.stringify(valid));
  assert.equal(result.fallback, false);
  assert.match(result.optimized_prompt, /订单接口/);
  assert.equal(result.optimized_prompt.includes("添加吧"), false);
  assert.equal(result.confidence, undefined);
  assert.equal(result.validation.semantic_equivalence_verified, false);
});

test("unsupported bindings, lost explicit constraints and malformed schemas fall back verbatim", () => {
  for (const raw of [null, "not-json", { ...valid, context_bindings: {} }, { ...valid, context_bindings: [{ reference: "添加", resolved: "为订单接口补充超时回归测试", evidence: "数据库连接池已经证实耗尽" }] }]) {
    const result = acceptRewrite(input, raw);
    assert.equal(result.fallback, true);
    assert.equal(result.optimized_prompt, input.user_prompt);
  }
  const constrained = { ...input, user_prompt: "分析超时，只分析原因，不要修改代码" };
  assert.equal(acceptRewrite(constrained, { ...valid, context_bindings: [] }).fallback, true);
});

test("constraint punctuation changes are allowed while substantive changes are rejected", () => {
  const source = { ...input, messages: [{ role: "user", content: "不要直接断言数据库有问题。" }] };
  const rewritten = { ...valid, context_bindings: [], optimized_prompt: "补充测试。不要直接断言数据库有问题；先查看证据。", preserved_constraints: ["不要直接断言数据库有问题。"] };
  assert.equal(acceptRewrite(source, rewritten).fallback, false);
  assert.equal(acceptRewrite(source, { ...rewritten, optimized_prompt: "补充测试，并断言数据库有问题。" }).fallback, true);
});

test("bounded transcripts include user and assistant text, exclude tools and duplicate current input", t => {
  const root = fixture(t);
  const file = path.join(root, "rollout.jsonl");
  const records = [
    { type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "接口超时" }] } },
    { type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: evidence }] } },
    { type: "response_item", payload: { role: "tool", content: "SECRET_TOOL_OUTPUT" } },
    { type: "response_item", payload: { role: "user", content: input.user_prompt } }
  ];
  fs.writeFileSync(file, records.map(JSON.stringify).join("\n") + "\n");
  const result = readConversation({ transcript_path: file, prompt: input.user_prompt }, { client: "codex" });
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1].content, evidence);
  assert.equal(JSON.stringify(result).includes("SECRET_TOOL_OUTPUT"), false);
  assert.ok(compactConversation([{ role: "assistant", content: "x".repeat(50000) }], { maxChars: 1000 })[0].content.length <= 1000);
});

test("Claude transcript follows active branch and does not mix sibling messages", t => {
  const root = fixture(t); const file = path.join(root, "claude.jsonl");
  fs.writeFileSync(file, [
    { uuid: "a", type: "user", message: { role: "user", content: "接口问题" } },
    { uuid: "b", parentUuid: "a", type: "assistant", message: { role: "assistant", content: "ABANDONED_BRANCH" } },
    { uuid: "c", parentUuid: "a", type: "assistant", message: { role: "assistant", content: evidence, model: "selected-model" } }
  ].map(JSON.stringify).join("\n"));
  const result = readConversation({ transcript_path: file }, { client: "claude" });
  assert.equal(result.lastModel, "selected-model");
  assert.equal(JSON.stringify(result).includes("ABANDONED_BRANCH"), false);
});

test("Codex provider reuses selected model and existing auth without returning secrets in rewrite logs", async t => {
  const root = fixture(t); const codexHome = path.join(root, ".codex"); fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model="configured-model"\nmodel_provider="company"\n[model_providers.company]\nbase_url="https://example.invalid/v1"\nrequires_openai_auth=true\n');
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-secret-do-not-log" }));
  const descriptor = resolveClientModel("codex", { model: "active-session-model" }, { home: root, env: {} });
  assert.equal(descriptor.model, "active-session-model");
  assert.equal(descriptor.headers.authorization, "Bearer test-secret-do-not-log");
  const result = await rewriteWithClient(input, {}, { resolveModel: () => descriptor, callModel: async () => ({ text: JSON.stringify(valid), model: descriptor.model, source: descriptor.source }) });
  assert.equal(result.backend, "client_model");
  assert.equal(result.context.message_count, 1);
  assert.equal(JSON.stringify(result).includes("test-secret"), false);
});

test("real HTTP model transport supplies context and no tools, handles model response", async t => {
  const server = http.createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.headers.authorization, "Bearer existing-key");
    assert.deepEqual(body.tools, []);
    assert.match(body.input[0].content[0].text, /订单接口/);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(valid) }] }], usage: { input_tokens: 1 } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const descriptor = { protocol: "responses", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: "selected", headers: { authorization: "Bearer existing-key" } };
  const result = await callClientModel(descriptor, prepareRewrite(input));
  assert.equal(acceptRewrite(input, result.text).fallback, false);
});

test("model failures preserve exact original and report failure instead of canned optimization", async () => {
  const result = await rewriteWithClient(input, {}, { resolveModel() { const error = new Error("must-not-log-secret"); error.code = "client_model_timeout"; throw error; } });
  assert.equal(result.optimized_prompt, input.user_prompt);
  assert.equal(result.fallback_reason, "client_model_timeout");
  assert.equal(JSON.stringify(result).includes("must-not-log-secret"), false);
});

test("OAuth-only configurations can delegate to native client without requesting new credentials", async () => {
  let invoked = false;
  const result = await rewriteWithClient(input, {}, {
    resolveModel() { const error = new Error("native"); error.code = "native_client_required"; throw error; },
    async nativeModel(current, request) {
      invoked = true;
      assert.equal(current.user_prompt, input.user_prompt);
      assert.match(request.system, /不调用任何工具/);
      return { text: JSON.stringify(valid), model: "logged-in-client-model" };
    }
  });
  assert.ok(invoked);
  assert.equal(result.fallback, false);
  assert.equal(result.model_source, "native_client");
});

test("missing provider-specific credential never falls back to another provider's key", t => {
  const root = fixture(t); fs.mkdirSync(path.join(root, ".codex"));
  fs.writeFileSync(path.join(root, ".codex", "config.toml"), 'model="selected"\nmodel_provider="company"\n[model_providers.company]\nenv_key="COMPANY_API_KEY"\nbase_url="https://example.invalid/v1"\n');
  fs.writeFileSync(path.join(root, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "unrelated-provider-key" }));
  assert.throws(() => resolveClientModel("codex", {}, { home: root, env: {} }), { code: "client_auth_unavailable" });
});

test("Claude adapter reuses configured endpoint, selected model and bearer authentication", t => {
  const root = fixture(t); fs.mkdirSync(path.join(root, ".claude"));
  fs.writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ model: "configured-claude", env: { ANTHROPIC_BASE_URL: "https://example.invalid", ANTHROPIC_AUTH_TOKEN: "existing-credential" } }));
  const descriptor = resolveClientModel("claude", { model: "active-claude" }, { home: root, env: {} });
  assert.equal(descriptor.model, "active-claude");
  assert.equal(descriptor.protocol, "anthropic");
  assert.equal(descriptor.headers.authorization, "Bearer existing-credential");
});

test("native authentication errors are recorded by status without leaking response content", async () => {
  const result = await rewriteWithClient(input, {}, {
    resolveModel() { const error = new Error(); error.code = "native_client_required"; throw error; },
    async nativeModel() { const error = new Error("secret-response-body"); error.code = "native_client_http_403"; throw error; }
  });
  assert.equal(result.fallback_reason, "native_client_http_403");
  assert.equal(result.optimized_prompt, input.user_prompt);
  assert.equal(JSON.stringify(result).includes("secret-response-body"), false);
});
