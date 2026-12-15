import { getConfig } from "./config.mjs";
import { normalizeInput, optimize, validateOptimization } from "./core.mjs";
import { writeAudit } from "./audit.mjs";

const tools = [
  {
    name: "optimize_prompt",
    description: "Rewrite a user prompt for clarity and execution while preserving intent and facts.",
    inputSchema: { type: "object", properties: { user_prompt: { type: "string" }, conversation_context: { type: "string" }, context: {}, mode: { type: "string", enum: ["auto_safe", "strict", "suggest"] } }, required: ["user_prompt"] }
  },
  {
    name: "validate_prompt",
    description: "Validate that an optimized prompt preserves the original intent and passes safety checks.",
    inputSchema: { type: "object", properties: { original_prompt: { type: "string" }, optimized_prompt: { type: "string" } }, required: ["original_prompt", "optimized_prompt"] }
  }
];

function reply(id, result) { return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"; }
function errorReply(id, code, message) { return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n"; }

export function startMcp(config = getConfig()) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", async (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { process.stdout.write(errorReply(null, -32700, "Invalid JSON")); continue; }
      if (message.method?.startsWith("notifications/")) continue;
      try {
        let result;
        if (message.method === "initialize") {
          result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "promptx", version: "0.5.23" } };
        } else if (message.method === "tools/list") {
          result = { tools };
        } else if (message.method === "tools/call") {
          const args = message.params?.arguments || {};
          if (message.params?.name === "optimize_prompt") {
            const input = normalizeInput(args);
            const optimized = await optimize(input, config);
            writeAudit(config, { type: "optimize", client: input.client || "mcp", request_id: input.request_id, original_prompt: input.user_prompt, optimized_prompt: optimized.optimized_prompt, result: optimized });
            result = { content: [{ type: "text", text: JSON.stringify(optimized) }], structuredContent: optimized };
          }
          else if (message.params?.name === "validate_prompt") result = { content: [{ type: "text", text: JSON.stringify(validateOptimization(args.original_prompt, { optimized_prompt: args.optimized_prompt }, config)) }] };
          else throw new Error(`Unknown tool: ${message.params?.name}`);
        } else if (message.method === "ping") result = {};
        else throw new Error(`Unknown method: ${message.method}`);
        process.stdout.write(reply(message.id, result));
      } catch (error) {
        process.stdout.write(errorReply(message.id, -32602, error.message));
      }
    }
  });
}
