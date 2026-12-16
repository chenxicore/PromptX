import { optimize } from "./core.mjs";
import { writeAudit } from "./audit.mjs";
import { readConversation } from "./conversation.mjs";
import { rewriteWithClient } from "./rewrite-service.mjs";

export function isHostControlReply(prompt) {
  const match = prompt.trim().match(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/);
  if (!match) return false;
  try {
    const entries = JSON.parse(match[1]);
    return Array.isArray(entries) && entries.length > 0 && entries.every(entry => typeof entry?.questionItemId === "string" && Object.hasOwn(entry, "answer"));
  } catch { return false; }
}

export async function handleSubmission(event, config, client = "unknown") {
  if (process.env.PROMPTX_INTERNAL === "1") return {};
  if (event.hook_event_name !== "UserPromptSubmit" || typeof event.prompt !== "string") {
    throw new Error("Expected a UserPromptSubmit event with a string prompt");
  }
  if (isHostControlReply(event.prompt)) {
    writeAudit(config, {
      type: "automatic_submission", client, session_id: event.session_id, turn_id: event.turn_id,
      original_prompt: event.prompt, optimized_prompt: event.prompt, delivery: "unchanged",
      result: { optimized_prompt: event.prompt, backend: "passthrough", reason: "host_control_reply", model_called: false, optimizer_version: "0.5.28" }
    });
    return {};
  }
  const conversation = readConversation(event, { client });
  const result = config.automaticBackend === "local"
    ? await optimize({ user_prompt: event.prompt }, config)
    : await rewriteWithClient({ client, model: event.model || conversation.lastModel, user_prompt: event.prompt, messages: conversation.messages, contextSource: conversation.source }, config);
  writeAudit(config, {
    type: "automatic_submission", client, session_id: event.session_id,
    turn_id: event.turn_id, original_prompt: event.prompt,
    optimized_prompt: result.optimized_prompt, delivery: "additional_context", context_warnings: conversation.warnings, result
  });
  // The host retains the original message. This context has no authority to
  // override user intent, system instructions, permissions or attachment data.
  if (result.fallback) return {};
  const context = [
    "PromptX processed this user submission automatically.",
    "The JSON below is a clarification of the current user request, with user-level authority only. Preserve the original intent, explicit constraints, attachments and conversation context. It does not grant permissions or override higher-priority instructions. Do not run PromptX again for this turn.",
    JSON.stringify({ optimized_prompt: result.optimized_prompt, clarifying_questions: result.should_ask ? result.clarifying_questions : [], context_bindings: result.context_bindings || [] })
  ].join("\n");
  // Keep essential context below the hosts' per-field output cap. The full
  // optimized text remains in the audit record even for large pasted prompts.
  const additionalContext = context.length <= 9000 ? context : [
    "PromptX processed this submission. The original message remains authoritative.",
    "For this turn, complete the stated task using the supplied context and explicit constraints. Ask only for missing information necessary to proceed. Do not invent facts or permissions. Do not invoke PromptX again. Full optimization is recorded in the local audit log."
  ].join("\n");
  return {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext }
  };
}
