import test from "node:test";
import assert from "node:assert/strict";
import { modelRequest, callClientModel } from "../src/client-model.mjs";
import { rewriteReasoning } from "../src/rewrite-reasoning.mjs";
import { rewriteGatewayInput } from "../src/gateway-rewrite.mjs";

const disabled = { thinking: { type: "disabled" } };
const low = { reasoning: { effort: "low" } };
const baseUrl = "https://test.invalid/v1";
test("choose reasoning controls by protocol and exact model family", () => {
  for (const [protocol, model, expected] of [
    ["anthropic", "claude-sonnet-4-5-20250929", disabled],
    ["anthropic", "anthropic/claude-opus-4-6", disabled],
    ["anthropic", "GLM-4.6V", disabled],
    ["anthropic", "deepseek-v4-pro", disabled],
    ["anthropic", "kimi-k2.5", disabled],
    ["anthropic", "qwen3.5-plus", disabled],
    ["chat", "qwen3.5-plus", { enable_thinking: false }],
    ["chat", "GLM-4.7", disabled],
    ["chat", "deepseek-v4-flash", disabled],
    ["chat", "gpt-5-mini", { reasoning_effort: "low" }],
    ["responses", "deepseek-v4-flash", { reasoning: { effort: "none" } }],
    ["responses", "gpt-5.4", low],
    ["responses", "gpt-6.3-astra", low],
    ["responses", "o4-mini", low],
    ["responses", "gpt-5-pro", {}],
    ["chat", "deepseek-reasoner", {}],
    ["anthropic", "kimi-k2-thinking", {}],
    ["anthropic", "glm-5.3", {}],
    ["anthropic", "company-gpt-5", {}],
    ["chat", "qwen3-235b-a22b-thinking-2507", {}],
    ["anthropic", "gpt-5", {}],
    ["responses", "claude-sonnet-4-6", {}],
    ["chat", "local/unknown", {}]
  ]) {
    const d = { protocol, model, baseUrl };
    assert.deepEqual(rewriteReasoning(d), expected, model);
    const { body } = modelRequest(d, { system: "test", user: "test" });
    assert.equal(body.model, model);
    for (const key of ["thinking", "enable_thinking", "reasoning", "reasoning_effort"]) assert.deepEqual(body[key], expected[key], model);
  }
});

test("unrelated rejections never replay user content", async () => {
  for (const [status, message] of [[400, "unknown parameter tools"], [401, "unsupported reasoning"],
    [403, "unsupported reasoning"], [422, "policy rejected"], [429, "unsupported reasoning"]]) {
    let calls = 0;
    const fetch = async () => { calls++; return new Response(message, { status }); };
    await assert.rejects(callClientModel({ protocol: "responses", model: "gpt-5", baseUrl }, {}, { fetch }),
      { code: "client_model_http_" + status });
    assert.equal(calls, 1);
  }
});

test("compatibility retry keeps the same deadline, validates the result and never leaks upstream errors", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(init);
    if (calls.length === 1) return new Response(JSON.stringify({ error: {
      param: "reasoning_effort", code: "unsupported_parameter", message: "confidential" } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "bad JSON" } }] }));
  };
  const result = await rewriteGatewayInput({ user_prompt: "改成30秒" }, { baseUrl, protocol: "chat", model: "gpt-5" }, {
    timeoutMs: 5000, callModel: (descriptor, request, options) => callClientModel(descriptor, request, { ...options, fetch })
  });
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(calls[2].body).reasoning_effort, undefined);
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(JSON.parse(calls[1].body).reasoning_effort, undefined);
  assert.equal(result.validation.valid, false);
  assert.equal(result.diagnostics.attempts[0].compatibility_retry.status, 400);
  assert.doesNotMatch(JSON.stringify(result), /confidential/);
});
