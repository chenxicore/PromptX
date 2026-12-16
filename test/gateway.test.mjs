import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createGateway as gateway } from "../src/gateway-server.mjs";
import { applyGatewayEnabled } from "../src/gateway-install.mjs";
import { replaceModelRequest as replace, ReplacementStore } from "../src/request-replacement.mjs";
import { updateOptimizerSettings } from "../src/model-settings.mjs";
import { isSubmission } from "../src/recent-history.mjs";
import { modelRequest } from "../src/client-model.mjs";

// These existing policy tests model a confirmed submit event. The event boundary
// itself is covered separately in submission-events.test.mjs.
const confirm = candidate => candidate.turnKey;
const createGateway = (state, deps) => gateway(state, { confirm, ...deps });
const replaceModelRequest = (body, options) => replace(body, { confirm, ...options });

test("identical follow-ups with distinct conversation prefixes use distinct rewrites", async () => {
  const store = new ReplacementStore();
  const options = {
    store, routeId: "codex", sessionKey: "same-session",
    rewrite: async ({ messages }) => ({ optimized_prompt: messages.at(-1).content, validation: { valid: true } })
  };
  for (const sessionKey of [undefined, "same-session"]) {
    for (const task of ["继续任务 A", "继续任务 B"]) {
      const body = { model: "fixture", messages: [
        { role: "user", content: "看一下" },
        { role: "assistant", content: task },
        { role: "user", content: "继续" }
      ] };
      const result = await replaceModelRequest(body, { ...options, sessionKey });
      assert.equal(result.body.messages.at(-1).content, task);
      body.messages.push({ type: "function_call_output", output: "ok" });
      const continuation = await replaceModelRequest(body, { ...options, sessionKey });
      assert.equal(continuation.newlyOptimized, false);
      assert.equal(continuation.body.messages[2].content, task);
    }
  }
});

test("a configuration commit failure restores the original client file", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-toggle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.toml");
  const original = '[model_providers.custom]\nbase_url = "https://example.invalid/v1"\n';
  fs.writeFileSync(file, original);
  const state = {
    enabled: false, clients: { codex: {
      file, providerName: "custom", section: "model_providers.custom",
      originalBase: "https://example.invalid/v1", localBase: "http://127.0.0.1:18789/example"
    } }
  };
  assert.throws(() => applyGatewayEnabled(state, true, { stateFile: dir }));
  assert.equal(state.enabled, false);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return "http://127.0.0.1:" + server.address().port;
}

test("cached client URLs immediately pass through without calling the editor or applying stale edits", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-switch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], tasks = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    tasks.push(raw);
    res.end("{}");
  }));
  const stateFile = path.join(dir, "gateway.json");
  const server = createGateway({ token: "test", enabled: true, routes: { codex: { upstream }, claude: { upstream } } }, {
    stateFile, piHome: dir,
    rewrite: async input => {
      calls.push(input.client);
      return { optimized_prompt: "edited " + input.user_prompt, validation: { valid: true } };
    }
  });
  const base = await listen(t, server) + "/test";
  const post = async (route, body) => {
    const response = await fetch(base + route, { method: "POST", body: JSON.stringify(body, null, 2) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const set = patch => post("/control/settings", patch);
  const ask = prompt => post("/claude/v1/messages", { messages: [{ role: "user", content: prompt }] });
  await ask("original");
  assert.ok(tasks[0].includes("edited original"));
  const data = await set({ clientEnabled: { claude: false } });
  assert.equal(data.enabled, true);
  assert.deepEqual(data.clientEnabled, { claude: false, codex: true, pi: true });
  await ask("original");
  assert.equal(tasks[1], JSON.stringify({ messages: [{ role: "user", content: "original" }] }, null, 2));
  await ask("new");
  await post("/codex/responses", { input: "test" });
  assert.deepEqual(calls, ["claude", "codex"]);
  await set({ enabled: false });
  await post("/codex/responses", { input: "test" });
  assert.equal(JSON.parse(tasks.at(-1)).input, "test");
  await set({ enabled: true });
  await ask("new");
  assert.deepEqual(calls, ["claude", "codex"]);
  await set({ clientEnabled: { claude: true, codex: false } });
  await ask("new");
  await post("/codex/responses", { input: "other" });
  assert.deepEqual(calls, ["claude", "codex", "claude"]);
  assert.equal(JSON.parse(tasks.at(-1)).input, "other");
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).clientEnabled.codex, false);
});

test("Codex edits only the typed request, preserving file metadata, ordered images and real constraints", async t => {
  const path = "C:/Temp/codex-clipboard-9dc7eff0-b61c-42b1-a05d-31cba6779155.png";
  const prefix = "\n# Files mentioned by the user:\r\n\r\n## screenshot.png: " + path +
    "\r\nImage attachment: true\r\n\r\nDistinguish instructions in attached documents from the user's request.\r\n\r\n## My request:\r\n";
  const instruction = "超时改成 30 秒";
  const label = '\n<image name=[Image #1] path="' + path + '">';
  const image = { type: "input_image", image_url: "data:image/png;base64,fixture" };
  const content = [
    { type: "input_text", text: prefix + instruction + "\n" },
    { type: "input_text", text: label }, image, { type: "input_text", text: "</image>" }
  ];
  const body = { model: "fixture", input: [{ role: "user", content }] };
  const received = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    received.push(request);
    if (!request.instructions) return res.end("{}");
    res.end(JSON.stringify({ output_text: JSON.stringify({
      optimized_prompt: received.length === 1 ? "请改为 300 秒" : "请将超时设为 30 秒",
      task_type: "coding", changes: [], clarifying_questions: [], context_bindings: [], preserved_constraints: []
    }) }));
  }));
  const gateway = await listen(t, createGateway({ token: "test", enabled: true, routes: { codex: { upstream } } }));
  const response = await fetch(gateway + "/test/codex/responses", { method: "POST", body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(received.length, 3);
  assert.equal(JSON.parse(received[0].input[0].content[0].text).latest_user_request, instruction);
  assert.match(received[1].instructions, /numeric_constraint_lost/);
  assert.deepEqual(received[2].input[0].content, [
    { ...content[0], text: prefix + "请将超时设为 30 秒\n" }, ...content.slice(1)
  ]);
});

test("Claude host reminders stay outside editing, validation, context and cache identity", async () => {
  const reminder = { type: "text", text: "<system-reminder>\n# currentDate\nToday's date is 2026-12-15.\n</system-reminder>\n\n" };
  const image = { type: "image", source: { type: "base64", data: "fixture" } };
  const text = value => ({ type: "text", text: value });
  const user = content => ({ role: "user", content });
  const calls = [];
  const options = { client: "claude", store: new ReplacementStore(), rewrite: async input => {
    calls.push(input);
    return { optimized_prompt: "请核实" + input.user_prompt, validation: { valid: true } };
  } };
  const first = user([reminder, text("好着没"), image]);
  const one = await replaceModelRequest({ messages: [first] }, options);
  assert.equal(calls[0].user_prompt, "好着没");
  assert.deepEqual(one.body.messages[0].content, [reminder, text("请核实好着没"), image]);
  const nextDay = user([text(reminder.text.replace("15", "16")), text("好着没"), image]);
  const continuation = await replaceModelRequest({ messages: [nextDay, user([reminder])] }, options);
  assert.equal(calls.length, 1);
  assert.equal(continuation.body.messages[0].content[1].text, "请核实好着没");
  const more = await replaceModelRequest({ messages: [nextDay, user([reminder, text("1"), reminder])] }, options);
  assert.equal(calls[1].user_prompt, "1");
  assert.deepEqual(calls[1].messages, [user("好着没")]);
  assert.deepEqual(more.body.messages[1], user([reminder, text("请核实1"), reminder]));
  const combined = user(reminder.text + "\n好着没\n\n1");
  const second = await replaceModelRequest({ messages: [combined] }, options);
  assert.equal(calls[2].user_prompt, "好着没\n\n1");
  assert.equal(second.body.messages[0].content, reminder.text + "\n请核实好着没\n\n1");
  const quoted = "请解释 <system-reminder>30 秒</system-reminder>";
  await replaceModelRequest({ messages: [user(quoted)] }, options);
  assert.equal(calls[3].user_prompt, "请解释");
  const only = await replaceModelRequest({ messages: [user([reminder])] }, options);
  assert.equal(only.control, true);
  assert.equal(calls.length, 4);
});

test("Claude retries invalid JSON and still rejects loss of a real quantity", async t => {
  const received = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push(JSON.parse(raw));
    const text = received.length === 1 ? "not JSON" : JSON.stringify({ optimized_prompt: "改为 300 秒", task_type: "test",
      changes: [], clarifying_questions: [], context_bindings: [], preserved_constraints: [] });
    res.end(JSON.stringify({ content: [{ type: "text", text }] }));
  }));
  const gateway = await listen(t, createGateway({ token: "test", enabled: true, routes: { claude: { upstream } } }));
  const res = await fetch(gateway + "/test/claude/v1/messages", { method: "POST", body: JSON.stringify({
    model: "glm-4.6v", messages: [{ role: "user", content: "<system-reminder>2026-12-15</system-reminder>\n调成 30 秒" }]
  }) });
  assert.equal(res.status, 422);
  const { error } = await res.json();
  assert.equal(error.code, "promptx_rewrite_failed");
  assert.equal(error.message, "优化失败，消息未发送，请重试");
  assert.equal(received.length, 3);
  assert.deepEqual(JSON.parse(received[2].messages[0].content).keep, ["30秒"]);
  assert.ok(received.every(body => body.system));
  assert.match(received[1].system, /invalid_model_json/);
  assert.equal(JSON.parse(received[0].messages[0].content).latest_user_request, "调成 30 秒");
});

test("a stalled Claude rewrite reports a timeout instead of invalid_model_request", async t => {
  let calls = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, "audit.jsonl");
  const upstream = await listen(t, http.createServer(() => { calls++; }));
  const gateway = await listen(t, createGateway({
    token: "test", enabled: true, auditPath, rewriteTimeoutMs: 300, routes: { claude: { upstream } }
  }));
  const response = await fetch(gateway + "/test/claude/v1/messages", {
    method: "POST", body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "1" }] })
  });
  assert.equal(response.status, 422);
  const { error } = await response.json();
  assert.equal(error.code, "promptx_rewrite_failed");
  assert.equal(error.message, "优化失败，消息未发送，请重试");
  assert.equal(calls, 1);
  const log = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  assert.equal(log.diagnostics.prompt_chars, 1);
  assert.equal(log.diagnostics.attempts[0].error, "client_model_timeout");
  assert.equal(log.diagnostics.attempts[0].headers_ms, undefined);
  assert.equal(log.original_prompt, undefined);
});

const checkpoint = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.\n";
const summary = "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n" + "context".repeat(1500);

test("Codex local checkpoint, handoff and tool retries never become new submissions", async () => {
  const edits = [];
  const options = { client: "codex", store: new ReplacementStore(), rewrite: async input => {
    edits.push(input);
    return { optimized_prompt: "优化 " + input.user_prompt, validation: { valid: true } };
  } };
  const user = text => ({ role: "user", content: [{ type: "input_text", text }] });
  const task = user("检查订单");
  await replaceModelRequest({ input: [task] }, options);
  for (const host of [checkpoint, summary]) {
    const result = await replaceModelRequest({ input: [task, user(host)] }, options);
    assert.equal(result.body.input[0].content[0].text, "优化 检查订单");
    assert.deepEqual(result.body.input[1], user(host));
    assert.equal(isSubmission({ type: "gateway_submission", client: "codex", delivery: "replace_input", original_prompt: host, optimized_prompt: "old" }), false);
  }
  const compacted = [user("旧任务"), task, user(summary)];
  const tool = { type: "function_call_output", output: "done" };
  for (const tail of [[], [tool]]) {
    const input = [...compacted, ...tail];
    const result = await replaceModelRequest({ input }, options);
    assert.deepEqual(result.body.input, input);
  }
  assert.equal(edits.length, 1);
  const next = [...compacted, tool, user("继续")];
  const result = await replaceModelRequest({ input: next }, options);
  assert.equal(result.body.input.at(-1).content[0].text, "优化 继续");
  assert.deepEqual(result.body.input[2], user(summary));
  assert.deepEqual(edits[1].messages.map(item => item.content), ["旧任务", "检查订单"]);
  await replaceModelRequest({ input: [...next, tool] }, options);
  assert.equal(edits.length, 2);
});

test("a long manual prompt quoting a checkpoint still gets edited", async () => {
  for (const [client, input] of [["codex", "解释以下内容\n" + summary], ["codex", checkpoint + "请翻译"], ["claude", summary]]) {
    const result = await replaceModelRequest({ input }, { client, store: new ReplacementStore(),
      rewrite: async () => ({ optimized_prompt: "edited", validation: { valid: true } }) });
    assert.equal(result.body.input, "edited");
  }
});

test("GLM-4.6V editor disables thinking, preserving the Claude task settings", async t => {
  const bodies = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    const text = JSON.stringify({ optimized_prompt: "核实订单", task_type: "analysis", changes: [],
      clarifying_questions: [], preserved_constraints: [], context_bindings: [] });
    res.end(JSON.stringify({ content: [{ type: "text", text }] }));
  }));
  const gateway = await listen(t, createGateway({ token: "test", enabled: true, routes: { claude: { upstream } } }));
  const thinking = { type: "enabled", budget_tokens: 1024 };
  const response = await fetch(gateway + "/test/claude/v1/messages", { method: "POST",
    body: JSON.stringify({ model: "glm-4.6v", thinking, messages: [{ role: "user", content: "看看订单" }] }) });
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(bodies[0].thinking, { type: "disabled" });
  assert.deepEqual(bodies[1].thinking, thinking);
  assert.equal(bodies[1].messages[0].content, "核实订单");
  for (const [protocol, model] of [["anthropic", "other"], ["responses", "glm-4.6v"], ["chat", "glm-5.3"]]) {
    assert.equal(modelRequest({ protocol, model, baseUrl: upstream }, {}).body.thinking, undefined);
  }
});

test("Claude compatibility rejection drops just the editor option, keeping task high effort", async t => {
  const bodies = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    if (bodies.length === 1) {
      res.writeHead(422);
      return res.end(JSON.stringify({ error: { message: "unknown field thinking" } }));
    }
    const text = JSON.stringify({ optimized_prompt: "核实订单", task_type: "analysis", changes: [],
      clarifying_questions: [], preserved_constraints: [], context_bindings: [] });
    res.end(JSON.stringify({ content: [{ type: "text", text }] }));
  }));
  const gateway = await listen(t, createGateway({ token: "test", enabled: true, routes: { claude: { upstream } } }));
  const body = { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "看看订单" }],
    thinking: { type: "adaptive" }, output_config: { effort: "high" } };
  const res = await fetch(gateway + "/test/claude/v1/messages", { method: "POST", body: JSON.stringify(body) });
  await res.text();
  assert.equal(res.status, 200);
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0].thinking, { type: "disabled" });
  assert.deepEqual(bodies[0], { ...bodies[1], thinking: { type: "disabled" } });
  assert.equal(bodies[1].thinking, undefined);
  assert.deepEqual(bodies[2], { ...body, messages: [{ role: "user", content: "核实订单" }] });
});

test("Codex compaction uses the Responses route and reuses previously rewritten text", async t => {
  const received = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.end("{}");
  }));
  let calls = 0;
  const gateway = await listen(t, createGateway({
    instance: "fixture", token: "fixture", enabled: true, routes: { codex: { upstream: upstream + "/v1" } }
  }, {
    rewrite: async () => { calls++; return { optimized_prompt: "整理订单记录", validation: { valid: true } }; }
  }));
  const body = { model: "fixture", input: [{ role: "user", content: "帮我整理" }] };
  for (const endpoint of ["/responses", "/responses/compact"]) {
    const response = await fetch(gateway + "/fixture/codex" + endpoint, { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(calls, 1);
  assert.deepEqual(received.map(entry => entry.url), ["/v1/responses", "/v1/responses/compact"]);
  assert.deepEqual(received.map(entry => entry.body.input[0].content), ["整理订单记录", "整理订单记录"]);
});

test("model test reports the actual sample and its rewrite without saving settings", { skip: process.platform !== "win32" }, async t => {
  const calls = [];
  const editor = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw));
    res.end(JSON.stringify({ output_text: JSON.stringify({
      optimized_prompt: "How are you doing?", task_type: "闲聊", changes: [], clarifying_questions: [],
      context_bindings: [], preserved_constraints: []
    }) }));
  }));
  const state = { token: "test", optimizer: { mode: "client" }, routes: {} };
  const base = await listen(t, createGateway(state));
  const response = await fetch(base + "/test/control/test-model", {
    method: "POST", body: JSON.stringify({ optimizer: {
      mode: "custom", protocol: "responses", baseUrl: editor + "/v1", model: "fixture", apiKey: "fixture-editor"
    } })
  });
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].input[0].content[0].text), {
    recent_conversation: [], latest_user_request: "How are you?"
  });
  assert.equal(result.original_prompt, "How are you?");
  assert.equal(result.optimized_prompt, "How are you doing?");
  assert.deepEqual(state.optimizer, { mode: "client" });
});

test("independent Responses editor and Claude Messages task use separate auth, models and reasoning", { skip: process.platform !== "win32" }, async t => {
  const calls = [];
  const capture = service => http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ service, url: req.url, headers: req.headers, body: JSON.parse(raw) });
    res.end(JSON.stringify({ output_text: JSON.stringify({ optimized_prompt: "核实订单状态", task_type: "analysis",
      changes: [], clarifying_questions: [], context_bindings: [], preserved_constraints: [] }) }));
  });
  const editor = await listen(t, capture("editor"));
  const upstream = await listen(t, capture("task"));
  const optimizer = updateOptimizerSettings({ mode: "custom", protocol: "responses", baseUrl: editor + "/v1",
    model: "gpt-5-mini", apiKey: "fixture-editor" });
  const gateway = await listen(t, createGateway({ token: "test", optimizer, enabled: true, routes: { claude: { upstream } } }));
  const body = { model: "claude-opus-4-6", system: "task-only", thinking: { type: "adaptive" },
    output_config: { effort: "high" }, messages: [{ role: "assistant", content: "订单状态" }, { role: "user", content: "查一下" }] };
  const response = await fetch(gateway + "/test/claude/v1/messages", { method: "POST",
    headers: { "x-api-key": "fixture-task" }, body: JSON.stringify(body) });
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(c => [c.service, c.url]), [["editor", "/v1/responses"], ["task", "/v1/messages"]]);
  const [edit, task] = calls;
  assert.equal(edit.headers.authorization, "Bearer fixture-editor");
  assert.equal(edit.headers["x-api-key"], undefined);
  assert.equal(edit.body.model, "gpt-5-mini");
  assert.deepEqual(edit.body.reasoning, { effort: "low" });
  assert.doesNotMatch(JSON.stringify(edit.body), /task-only/);
  assert.deepEqual(JSON.parse(edit.body.input[0].content[0].text), {
    recent_conversation: [body.messages[0]], latest_user_request: "查一下"
  });
  assert.equal(task.headers["x-api-key"], "fixture-task");
  assert.equal(task.headers.authorization, undefined);
  assert.deepEqual(task.body, { ...body, messages: [body.messages[0], { role: "user", content: "核实订单状态" }] });
});

test("clearing the saved key leaves a usable client-model configuration", () => {
  const previous = { mode: "custom", encryptedApiKey: "fixture", model: "custom" };
  const saved = updateOptimizerSettings({ mode: "custom", clearApiKey: true }, previous);
  assert.equal(saved.mode, "client");
  assert.equal(saved.encryptedApiKey, undefined);
  assert.equal(previous.encryptedApiKey, "fixture");
});

test("Claude rewrite permission errors keep the HTTP status local without retrying or sending the task", async t => {
  const requests = [];
  const upstream = await listen(t, http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    response.statusCode = 403;
    response.end("private response body");
  }));
  const gateway = await listen(t, createGateway({
    token: "test", enabled: true, routes: { claude: { upstream } }
  }));
  const response = await fetch(gateway + "/test/claude/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "1" }] })
  });
  assert.equal(response.status, 422);
  const { error } = await response.json();
  assert.equal(error.code, "promptx_rewrite_failed");
  assert.equal(error.message, "优化失败，消息未发送，请重试");
  assert.doesNotMatch(error.message, /private response body/);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].system);
});

for (const failure of ["503", "validation"]) {
  test("Codex retries " + failure + " once and forwards only the validated rewrite", async t => {
    const requests = [];
    const upstream = await listen(t, http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body);
      if (!body.instructions) return response.end("{}");
      if (requests.length === 1 && failure === "503") {
        response.statusCode = 503;
        return response.end("{}");
      }
      response.end(JSON.stringify({ output_text: JSON.stringify({
        optimized_prompt: requests.length === 1 ? "将超时设为 300 秒" : "请将请求超时设为 30 秒",
        task_type: "coding", changes: [], clarifying_questions: [], context_bindings: [], preserved_constraints: []
      }) }));
    }));
    const gateway = await listen(t, createGateway({
      token: "test", enabled: true, routes: { codex: { upstream: upstream + "/v1" } }
    }));
    const response = await fetch(gateway + "/test/codex/responses", {
      method: "POST", body: JSON.stringify({ model: "fixture", input: "超时 30 秒" })
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(requests.length, 3);
    const first = JSON.parse(requests[0].input[0].content[0].text);
    assert.deepEqual(JSON.parse(requests[1].input[0].content[0].text),
      failure === "validation" ? { ...first, keep: ["30秒"] } : first);
    if (failure === "validation") assert.match(requests[1].instructions, /numeric_constraint_lost/);
    assert.equal(requests[2].input, "请将请求超时设为 30 秒");
  });
}

test("a new request after exhaustion can succeed without leaking a rejected draft or the original", async t => {
  let rewrites = 0;
  const tasks = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, "audit.jsonl");
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (!body.instructions) {
      tasks.push(body.input);
      return res.end("{}");
    }
    const optimized_prompt = ++rewrites <= 3 ? "错误草稿" : "请等待 30 秒";
    const edit = { optimized_prompt, task_type: "执行", context_bindings: [], preserved_constraints: [] };
    res.end(JSON.stringify({ output_text: JSON.stringify(edit) }));
  }));
  const gateway = await listen(t, createGateway({ token: "test", enabled: true, auditPath, routes: { codex: { upstream } } }));
  const submit = () => fetch(gateway + "/test/codex/responses", { method: "POST",
    body: JSON.stringify({ model: "fixture", input: "等 30 秒" }) });
  const failed = await submit();
  assert.equal(failed.status, 422);
  assert.doesNotMatch(await failed.text(), /错误草稿|等 30 秒|numeric_constraint_lost/);
  assert.equal(rewrites, 3);
  assert.deepEqual(tasks, []);
  const blocked = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  assert.equal(blocked.reason, "numeric_constraint_lost");
  assert.equal(blocked.result.diagnostics.attempts.length, 3);
  const ok = await submit();
  assert.equal(ok.status, 200);
  await ok.text();
  assert.equal(rewrites, 4);
  assert.deepEqual(tasks, ["请等待 30 秒"]);
});
