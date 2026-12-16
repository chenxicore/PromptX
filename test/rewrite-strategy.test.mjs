import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { prepareRewrite } from "../src/rewrite-policy.mjs";
import { rewriteGatewayInput } from "../src/gateway-rewrite.mjs";

const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });

test("topic cues adapt to task and recent user context without interpolating user data into policy", () => {
  for (const [prompt, cue] of [
    ["把部署指南写成文档", "文档："], ["对比架构方案", "设计："], ["新增函数", "编码："],
    ["排查导入异常", "调试："], ["统计转化率", "数据："]
  ]) {
    const prepared = prepareRewrite({ user_prompt: "继续", messages: [user(prompt + " ONLY_USER_DATA"), assistant("添加命令行入口")] });
    assert.ok(prepared.system.includes(cue));
    assert.ok(prepared.system.includes("已授权"));
    assert.doesNotMatch(prepared.system, /ONLY_USER_DATA|添加命令行入口/);
    assert.match(prepared.user, /ONLY_USER_DATA/);
  }
});

test("short clear questions stay lean and an ambiguous follow-up requests a choice in the task body", () => {
  const simple = prepareRewrite({ user_prompt: "什么是 HTTP？" });
  assert.doesNotMatch(simple.system, /追问：|编码：|设计：|调试：/);
  assert.match(simple.system, /简单问题用一句话/);
  const ambiguous = prepareRewrite({ user_prompt: "关掉这个", messages: [user("有两种声音"), assistant("可以关闭提示音和背景音乐。")] });
  assert.match(ambiguous.system, /绝不默认全选/);
  assert.match(ambiguous.system, /正文只问/);
});

test("generation adds no preflight model calls or review requests, including for multi-step tasks", async () => {
  const input = { user_prompt: "按刚才的条件给个方案", messages: [user("两种架构的运行成本要比较。")] };
  let calls = 0;
  const result = await rewriteGatewayInput(input, {}, { callModel: async (_, request) => {
    calls++;
    assert.match(request.system, /设计：/);
    assert.match(request.system, /多步骤按依赖组织/);
    return { text: { optimized_prompt: "比较两种架构的运行成本，给出方案。", task_type: "设计",
      context_bindings: [{ reference: "刚才的条件", resolved: "运行成本", evidence: "两种架构的运行成本" }], preserved_constraints: [] } };
  } });
  assert.equal(calls, 1);
  assert.equal(result.validation.valid, true);
});

test("benchmark cases use shorter instructions than the frozen baseline", () => {
  const baseline = fs.readFileSync(new URL("../eval/baseline.txt", import.meta.url), "utf8");
  for (const name of ["cases", "holdout", "stress"]) {
    const items = JSON.parse(fs.readFileSync(new URL("../eval/" + name + ".json", import.meta.url), "utf8"));
    for (const input of items) assert.ok(prepareRewrite(input).system.length < baseline.length);
  }
});
