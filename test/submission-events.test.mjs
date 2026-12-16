import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { claudeEvent, SubmissionEvents, submissionContext } from "../src/submission-events.mjs";
import { replaceModelRequest, ReplacementStore } from "../src/request-replacement.mjs";

const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });
const reminder = "<system-reminder>2026-12-15</system-reminder>";
const messages = [user("earlier"), assistant("done"), user("continue")];
const tool = { type: "custom_tool_call_output", output: "tool data" };

function fixture() {
  const edits = [], events = new SubmissionEvents();
  const session = randomUUID();
  const options = {
    store: new ReplacementStore(), client: "claude", sessionKey: session,
    confirm: candidate => events.claim(session, candidate),
    rewrite: async input => {
      edits.push(input);
      return { optimized_prompt: "edited", validation: { valid: true } };
    }
  };
  function submit(prompt, session_id = session) {
    const event = claudeEvent({ session_id, hook_event_name: "UserPromptSubmit", prompt, prompt_id: randomUUID() });
    assert.equal(events.record(event), true);
  }
  return { options, edits, submit };
}

test("missing evidence, unknown input shapes, host summaries and history are transparent", async () => {
  const { options, edits, submit } = fixture();
  submit("continue", "unrelated-session");
  for (const body of [
    {}, null, { input: "continue" }, { messages }, { messages: [user("old"), assistant("done")] },
    { input: [user("unrecognized host summary")] }, { messages: [user([null])] },
    { messages: [user(reminder)] }, { messages: [{ role: "user", content: [{ type: "tool_result", content: "continue" }] }] }
  ]) {
    const r = await replaceModelRequest(body, options);
    assert.equal(r.body, body);
    assert.equal(r.changed, false);
  }
  assert.equal(edits.length, 0);
});

test("a submit signal authorizes only its matching user message, never a tool tail", async () => {
  const { options, edits, submit } = fixture();
  submit("continue");
  for (const tail of [tool, assistant("answer"), user(reminder), { type: "reasoning" }, { role: "tool" }, user("automatic summary")]) {
    const body = { messages: [...messages, tail] };
    assert.equal((await replaceModelRequest(body, options)).body, body);
  }
  assert.equal(edits.length, 0);
  const batch = await Promise.all(Array.from({ length: 5 }, () => replaceModelRequest({ messages }, options)));
  assert.equal(batch.filter(item => item.newlyOptimized).length, 1);
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].messages, messages.slice(0, 2));
  for (const store of [options.store, new ReplacementStore()]) {
    const input = [...messages];
    for (let i = 0; i < 20; i++) {
      input.push(tool);
      const r = await replaceModelRequest({ input }, { ...options, store });
      assert.equal(r.changed, store === options.store);
    }
  }
  assert.equal(edits.length, 1);
  submit("continue");
  await replaceModelRequest({ messages }, options);
  assert.equal(edits.length, 2);
});

test("concurrent failures share one rewrite, a later retry recomputes and caches only success", async () => {
  const { options, submit } = fixture();
  let calls = 0;
  options.rewrite = async () => {
    calls++;
    return calls === 1 ? { fallback: true, fallback_reason: "numeric_constraint_lost" }
      : { optimized_prompt: "edited", validation: { valid: true } };
  };
  submit("continue");
  await Promise.all(Array.from({ length: 3 }, () =>
    assert.rejects(replaceModelRequest({ messages }, options), { code: "numeric_constraint_lost" })));
  assert.equal((await replaceModelRequest({ messages: [...messages, tool] }, options)).changed, false);
  assert.equal(calls, 1);
  for (let index = 0; index < 3; index++) {
    assert.equal((await replaceModelRequest({ messages }, options)).body.messages.at(-1).content, "edited");
  }
  assert.equal(calls, 2);
  submit("continue");
  await replaceModelRequest({ messages }, options);
  assert.equal(calls, 3);
});

test("Claude matches a hook with inline reminders plus a separate request preamble", async () => {
  const { options, edits, submit } = fixture();
  const prompt = "first " + reminder + " second";
  submit(prompt);
  const content = [reminder, prompt].map(text => ({ type: "text", text }));
  const result = await replaceModelRequest({ messages: [user(content), { role: "system", content: "route" }] }, options);
  assert.equal(edits[0].user_prompt, "first\nsecond");
  assert.deepEqual(result.body.messages[0].content[0], content[0]);
  assert.ok(result.body.messages[0].content[1].text.includes(reminder));
});

test("inline reminders are retained for the host only, including in prior turns", async () => {
  const { options, edits, submit } = fixture();
  submit("first\nsecond");
  const input = [user("prior" + reminder + "end"), assistant("ok"), user("first\n" + reminder + "\nsecond")];
  const result = await replaceModelRequest({ input }, options);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].user_prompt, "first\nsecond");
  assert.doesNotMatch(JSON.stringify(edits), /system-reminder|2026/);
  assert.ok(result.body.input[2].content.includes(reminder));
  assert.ok(result.body.input[2].content.includes("edited"));
  assert.equal(result.body.input[0], input[0]);
});

test("Codex verifies a current UserMessage in the same root turn before starting work", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "px-submit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const thread_id = randomUUID(), turn_id = randomUUID();
  fs.mkdirSync(path.join(home, "sessions"));
  let file = path.join(home, "sessions", "rollout-" + randomUUID() + "_" + thread_id + ".jsonl");
  const metadata = { request_kind: "turn", agent_name: "/root", thread_id, turn_id };
  const { options, edits } = fixture();
  const run = async (overrides = {}, input = [user("continue")]) => {
    const body = { input };
    const context = submissionContext({ client: "codex", headers: {
      "x-codex-turn-metadata": JSON.stringify({ ...metadata, ...overrides })
    }, body }, new SubmissionEvents(), home);
    return replaceModelRequest(body, { ...options, ...context, client: "codex" });
  };
  const append = payload => fs.appendFileSync(file, JSON.stringify({ type: "event_msg", payload, timestamp: new Date().toISOString() }) + "\n");
  await run();
  append({ type: "task_started", turn_id, turn_attribution: { turn_trigger: "composer" } });
  append({ type: "item_completed", thread_id, turn_id, item: { type: "UserMessage", content: [{ type: "text", text: "continue" }] } });
  fs.appendFileSync(file, JSON.stringify({ type: "response_item", payload: { role: "developer" } }) + "\n");
  await run({ request_kind: "compact" });
  await run({ turn_id: randomUUID() });
  await run({ agent_name: "/root/helper" });
  await run({}, [user("auto summary")]);
  assert.equal(edits.length, 0);
  assert.equal((await run()).changed, true);
  await run();
  assert.equal(edits.length, 1);
  options.store = new ReplacementStore();
  append({ type: "task_complete", turn_id });
  assert.equal((await run()).changed, false);
  assert.equal(edits.length, 1);
  // The desktop keeps the original file and resumes into a new segment.
  fs.utimesSync(file, new Date(0), new Date(0));
  file = path.join(home, "sessions", "rollout-" + thread_id + "_" + randomUUID() + ".jsonl");
  const resumed = randomUUID();
  append({ type: "task_started", turn_id: resumed, turn_attribution: { turn_trigger: "composer" } });
  append({ type: "item_completed", thread_id, turn_id: resumed, item: { type: "UserMessage", content: [{ type: "text", text: "continue" }] } });
  assert.equal((await run()).changed, false);
  assert.equal((await run({ turn_id: resumed })).changed, true);
  assert.equal(edits.length, 2);
});
