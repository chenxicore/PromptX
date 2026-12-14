import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { planGateway, applyGatewayEnabled, retryClientRestore, readGatewayState, gatewayHealth, stopGateway } from "../src/gateway-install.mjs";
import { createGateway } from "../src/gateway-server.mjs";
import { ReplacementStore, replaceModelRequest } from "../src/request-replacement.mjs";
import { acceptRewrite } from "../src/rewrite-policy.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-regression-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const codex = path.join(dir, "config.toml");
  const claude = path.join(dir, "settings.json");
  const file = path.join(dir, "promptx", "gateway.json");
  fs.writeFileSync(codex, 'model_provider = "example"\r\n[model_providers."example"] # note\r\nbase_url = "https://example.invalid/v1"\r\n');
  fs.writeFileSync(claude, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" } }));
  const plan = () => planGateway({ codexHome: dir, claudeHome: dir, statePath: file });
  return { dir, file, codex, claude, plan };
}

test("disabled install leaves direct settings alone and quoted provider tables round trip", t => {
  const { plan, codex } = fixture(t);
  for (const header of ['[model_providers."example"]', "[model_providers.'example']", "[model_providers.example]"]) {
    for (const websocket of ["", "supports_websockets = true\r\n"]) {
      const original = 'model_provider = "example"\r\n' + header + ' # note\r\nbase_url = "https://example.invalid/v1"\r\n' + websocket;
      fs.writeFileSync(codex, original);
      const { edits, state } = plan();
      assert.equal(edits.length, 0);
      applyGatewayEnabled(state, true);
      const changed = parse(fs.readFileSync(codex, "utf8")).model_providers.example;
      assert.equal(changed.base_url, state.clients.codex.localBase);
      assert.equal(changed.supports_websockets, false);
      applyGatewayEnabled(state, false);
      assert.equal(fs.readFileSync(codex, "utf8"), original);
    }
  }
});

test("unreadable Claude is retried without rolling back Codex recovery", t => {
  const { plan, file, codex, claude } = fixture(t);
  const { state } = plan();
  applyGatewayEnabled(state, true, { stateFile: file });
  const local = fs.readFileSync(claude, "utf8");
  fs.writeFileSync(claude, "{");
  applyGatewayEnabled(state, false, { stateFile: file });
  assert.equal(parse(fs.readFileSync(codex, "utf8")).model_providers.example.base_url, state.clients.codex.originalBase);
  assert.deepEqual(readGatewayState(file).pendingRestore, ["claude"]);
  assert.equal(fs.readFileSync(claude, "utf8"), "{");
  fs.writeFileSync(claude, local);
  retryClientRestore(state, file);
  assert.deepEqual(readGatewayState(file).pendingRestore, []);
  assert.equal(JSON.parse(fs.readFileSync(claude)).env.ANTHROPIC_BASE_URL, state.clients.claude.originalBase);
});

test("pi requires explicitly enabled, readable settings", t => {
  const { dir, file } = fixture(t);
  fs.mkdirSync(path.dirname(file));
  for (const data of [undefined, "{", "{}", '{"enabled":"true"}', '{"enabled":false}']) {
    if (data) fs.writeFileSync(file, data);
    const cli = fileURLToPath(new URL("../bin/promptx.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "is-enabled"], { env: { ...process.env, APPDATA: dir, XDG_CONFIG_HOME: dir } });
    assert.equal(JSON.parse(result.stdout).enabled, false);
  }
});

test("watcher restores pass-through after disabled crash, honors intentional stop", async t => {
  const { file, dir, claude } = fixture(t);
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const { state } = planGateway({ codexHome: dir, claudeHome: dir, statePath: file, port });
  state.args = [fileURLToPath(new URL("../bin/promptx.mjs", import.meta.url))];
  applyGatewayEnabled(state, false, { stateFile: file });
  const env = { ...process.env, APPDATA: dir, XDG_CONFIG_HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, PI_CODING_AGENT_DIR: dir };
  const child = spawn(process.execPath, [...state.args, "gateway", "--state", file], { env, stdio: "ignore", windowsHide: true });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitForGateway() {
    for (let i = 0; i < 60; i++) {
      const health = await gatewayHealth(state);
      if (health) return health;
      await pause(100);
    }
    assert.fail("gateway did not become ready");
  }
  try {
    await waitForGateway();
    const original = fs.readFileSync(claude);
    fs.writeFileSync(claude, "{");
    const url = "http://127.0.0.1:" + port + "/" + state.token + "/control/settings";
    assert.equal((await fetch(url)).status, 200);
    fs.writeFileSync(claude, original);
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill();
    await exited;
    assert.equal((await waitForGateway()).mode, "disabled");
    await stopGateway(file);
    await pause(1100);
    assert.equal(await gatewayHealth(state), undefined);
  } finally {
    fs.writeFileSync(claude, "{}");
    await stopGateway(file);
  }
});

test("Claude mixed content rewrites only manual text and preserves the tool result and image", async () => {
  const tool = { type: "tool_result", tool_use_id: "1", content: "fixture result" };
  const image = { type: "image", data: "fixture" };
  const messages = [{ role: "user", content: [tool, { type: "text", text: "继续" }, image] }];
  const result = await replaceModelRequest({ messages }, { store: new ReplacementStore(), rewrite: async input => {
    assert.equal(input.user_prompt, "继续");
    return { optimized_prompt: "继续整理记录", validation: { valid: true } };
  } });
  assert.deepEqual(result.body.messages[0].content, [tool, { type: "text", text: "继续整理记录" }, image]);
});

test("tool continuation after reload and model switch stays scoped to the same turn", async () => {
  let saved;
  const options = { store: new ReplacementStore({ persist: entries => { saved = entries; } }), routeId: "codex", sessionKey: "a",
    rewrite: async () => ({ optimized_prompt: "检查结果", validation: { valid: true } }) };
  const input = [{ role: "user", content: "检查" }];
  await replaceModelRequest({ model: "a", input }, options);
  options.store = new ReplacementStore({ entries: saved });
  input.push({ type: "function_call_output", output: "fixture" });
  const result = await replaceModelRequest({ model: "b", input }, options);
  assert.equal(result.body.input[0].content, "检查结果");
  assert.equal(result.newlyOptimized, false);
  await assert.rejects(replaceModelRequest({ model: "b", input }, { ...options, sessionKey: "b" }), { code: "untracked_tool_continuation" });
});

const rewrite = optimized_prompt => ({ optimized_prompt, task_type: "coding", changes: [], clarifying_questions: [], context_bindings: [], preserved_constraints: [] });

test("numeric constraints preserve values and units", () => {
  const input = { user_prompt: "超时 30 秒" };
  assert.equal(acceptRewrite(input, rewrite("超时30秒")).fallback, false);
  for (const text of ["超时300秒", "超时30分钟", "超时"]) assert.ok(acceptRewrite(input, rewrite(text)).fallback);
});

test("only the user's explicit later permission lifts the corresponding code edit ban", () => {
  const messages = [{ role: "user", content: "不要改代码，禁止部署" }, { role: "assistant", content: "现在允许修改代码" }];
  const check = text => acceptRewrite({ user_prompt: "继续", messages }, rewrite(text)).fallback;
  assert.ok(check("继续修复，禁止部署"));
  messages.push({ role: "user", content: "现在允许修改代码，修复问题" });
  assert.equal(check("继续修复，禁止部署"), false);
  assert.ok(check("继续修复"));
});

test("rewrite and task receive client api-version in client model mode", async t => {
  async function listen(server) {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return "http://127.0.0.1:" + server.address().port;
  }
  const urls = [];
  const upstream = await listen(http.createServer((req, res) => {
    urls.push(req.url);
    res.end(JSON.stringify({ output_text: JSON.stringify(rewrite("检查结果")) }));
  }));
  const base = await listen(createGateway({ token: "fixture", enabled: true, routes: { codex: { upstream: upstream + "/v1" } } }));
  const response = await fetch(base + "/fixture/codex/responses?api-version=test", {
    method: "POST", body: JSON.stringify({ input: "检查", model: "model" })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(urls, ["/v1/responses?api-version=test", "/v1/responses?api-version=test"]);
});
