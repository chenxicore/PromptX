// Codex can send both sides of a local compaction as user-role messages on
// /responses. Match its templates, never a length threshold or a keyword.
const CHECKPOINT = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.";
const CHECKPOINT_END = "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.";
const HANDOFF = "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";

export function isCodexCompaction(client, text) {
  if (client !== "codex" || typeof text !== "string") return false;
  const value = text.trim();
  return (value.startsWith(CHECKPOINT) && value.endsWith(CHECKPOINT_END)) ||
    (value.startsWith(HANDOFF) && /^\r?\n/.test(value.slice(HANDOFF.length)));
}
