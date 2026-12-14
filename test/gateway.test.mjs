import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createGateway } from "../src/gateway-server.mjs";
import { applyGatewayEnabled } from "../src/gateway-install.mjs";
import { replaceModelRequest, ReplacementStore } from "../src/request-replacement.mjs";
import { updateOptimizerSettings } from "../src/model-settings.mjs";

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

test("clearing the saved key leaves a usable client-model configuration", () => {
  const previous = { mode: "custom", encryptedApiKey: "fixture", model: "custom" };
  const saved = updateOptimizerSettings({ mode: "custom", clearApiKey: true }, previous);
  assert.equal(saved.mode, "client");
  assert.equal(saved.encryptedApiKey, undefined);
  assert.equal(previous.encryptedApiKey, "fixture");
});
