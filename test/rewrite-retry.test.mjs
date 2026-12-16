import test from "node:test";
import assert from "node:assert/strict";
import { rewriteGatewayInput } from "../src/gateway-rewrite.mjs";
import { acceptRewrite, prepareRewrite } from "../src/rewrite-policy.mjs";

const edit = (optimized_prompt, preserved_constraints = []) => ({
  optimized_prompt, preserved_constraints, context_bindings: [], task_type: "分析"
});
const history = [{ role: "user", content: "请给最简单的代码。不要修改代码。" }];

test("ordinary synonyms retain meaning, but not a missing object or reversed ban", () => {
  const input = { messages: history, user_prompt: "看看" };
  const check = text => acceptRewrite(input, edit(text, ["最简单的代码", "不要修改代码"]));
  const good = check("请给尽可能简单的示例代码，禁止改动代码。");
  assert.equal(good.fallback, false);
  assert.deepEqual(good.preserved_constraints, ["最简单的代码", "不要修改代码"]);
  for (const text of ["请给最简单的代码，可以改代码", "请给完整的架构图，不要修改代码", "请给最简单的代码，取消禁止改动代码"]) {
    assert.equal(check(text).fallback_reason, "historical_constraint_lost");
  }
});

test("whole paths, flag values, units, repeated quantities and explicit limits are protected", () => {
  for (const [user_prompt, change, flag] of [
    ["读取 C:\\项目\\app.js", "读取 C:\\项目\\app.jsx", "path_constraint_lost"],
    ["查看 /tmp/log", "查看 /tmp/log.bak", "path_constraint_lost"],
    ["查看 src/app.js", "查看 src/app.ts", "path_constraint_lost"],
    ['查看 "C:\\Program Files\\a.txt"', '查看 "C:\\Program Files\\b.txt"', "path_constraint_lost"],
    ["运行 --mode fast", "运行 --mode slow", "parameter_constraint_lost"],
    ["运行 --dry-run", "运行 --dry-run-now", "parameter_constraint_lost"],
    ["运行 --port=80 --size=20", "运行 --port=20 --size=80", "parameter_constraint_lost"],
    ["设为 5 秒和 5 秒", "设为 5 秒和 5 分钟", "numeric_constraint_lost"],
    ["最多 2 次", "至少 2 次", "explicit_constraint_lost"],
    ["不要改代码", "允许改代码", "explicit_constraint_lost"]
  ]) {
    assert.equal(acceptRewrite({ user_prompt }, edit("请" + user_prompt)).fallback, false, user_prompt);
    assert.ok(acceptRewrite({ user_prompt }, edit(change)).validation.flags.includes(flag), change);
  }
});

test("local formatting repair and protected code use a single short request", async () => {
  const block = "```js\n" + "const n = 100;\n".repeat(800) + "```";
  const input = { user_prompt: "看看\n" + block };
  let calls = 0;
  const result = await rewriteGatewayInput(input, {}, { callModel: async (_, request) => {
    calls++;
    assert.ok(request.user.length < 150);
    assert.equal(JSON.parse(request.user).latest_user_request, "看看\n[[PX_CODE_1]]");
    return { text: JSON.stringify(edit("请检查代码。\n[[PX_CODE_1]]")).replace(/}$/, ",}") };
  } });
  assert.equal(calls, 1);
  assert.equal(result.optimized_prompt, "请检查代码。\n" + block);
  assert.equal(result.fallback, false);
  for (const text of ["请检查代码", "[[PX_CODE_2]]", "[[PX_CODE_1]][[PX_CODE_1]]"]) {
    assert.equal(acceptRewrite(input, edit(text)).fallback_reason, "code_block_changed");
  }
  const collision = "[[PX_CODE_1]]\n" + block;
  assert.equal(JSON.parse(prepareRewrite({ user_prompt: collision }).user).latest_user_request, collision);
});

test("correction carries evidence between attempts and never sends the rejected text", async () => {
  const requests = [];
  const input = { user_prompt: "检查 /etc/app.conf，超时 30 秒", messages: history };
  const result = await rewriteGatewayInput(input, {}, { callModel: async (_, request) => {
    requests.push(request);
    const text = [
      edit("rejected draft", ["不要修改代码"]),
      edit("检查 /etc/app.conf，超时 30 秒"),
      edit("请检查 /etc/app.conf，超时 30 秒。禁止改动代码。")
    ][requests.length - 1];
    return { text };
  } });
  assert.equal(requests.length, 3);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.diagnostics.attempts[1].flags, ["historical_constraint_lost"]);
  assert.deepEqual(JSON.parse(requests[1].user).keep.sort(), ["不要修改代码", "30秒", "/etc/app.conf"].sort());
  assert.deepEqual(JSON.parse(requests[2].user).keep, ["不要修改代码"]);
  for (const request of requests.slice(1)) {
    assert.doesNotMatch(request.system, /不要修改代码|rejected draft/);
    assert.doesNotMatch(request.user, /rejected draft/);
    assert.ok(request.system.length < requests[0].system.length);
  }
  assert.match(requests[2].system, /最小改写/);
});

test("three calls share 40 seconds even if the configured timeout is longer", async () => {
  let time = 0;
  const budgets = [];
  const result = await rewriteGatewayInput({ user_prompt: "修改 30 秒" }, {}, {
    timeoutMs: 60000, now: () => time, callModel: async (_, request, options) => {
      budgets.push(options.timeoutMs);
      time += 12000;
      return { text: edit("改为 3 秒") };
    }
  });
  assert.equal(result.fallback, true);
  assert.deepEqual(budgets, [40000, 28000, 16000]);
  assert.equal(result.elapsed_ms, 36000);
});

test("insufficient remaining time suppresses retries and a late successful reply is blocked", async () => {
  for (const elapsed of [39500, 40001]) {
    let time = 0;
    let calls = 0;
    const promise = rewriteGatewayInput({ user_prompt: "检查" }, {}, {
      now: () => time, callModel: async () => {
        calls++;
        time += elapsed;
        return { text: elapsed < 40000 ? "bad" : edit("请检查") };
      }
    });
    if (elapsed < 40000) assert.equal((await promise).fallback, true);
    else await assert.rejects(promise, { code: "client_model_timeout" });
    assert.equal(calls, 1);
  }
});
