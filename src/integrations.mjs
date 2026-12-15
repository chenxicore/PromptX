import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeDefaultConfig } from "./config.mjs";

const skill = `---
name: promptx-optimizer
description: Inspect or troubleshoot PromptX automatic prompt optimization, or preview a prompt when explicitly requested.
---

PromptX replaces user text before the task model receives it. Codex and Claude Code route inference requests through a local replacement gateway; pi uses an input extension. Rewriting or validation failure blocks the request instead of sending the original. Run \`promptx auto-status\` to inspect client routing and \`promptx audit --tail 1\` to review original text, replacement, and delivery. The rewrite call sends the original prompt to the configured upstream model and may appear as a separate gateway request. Manual preview: \`promptx rewrite --client codex\` or \`promptx rewrite --client claude\` with JSON containing user_prompt and messages.
`;

function skillFiles(home) {
  return [
    path.join(home, ".codex", "skills", "promptx-optimizer", "SKILL.md"),
    path.join(home, ".claude", "skills", "promptx-optimizer", "SKILL.md"),
    path.join(home, ".pi", "agent", "skills", "promptx-optimizer", "SKILL.md")
  ];
}

export function uninstallSkills(home = os.homedir()) {
  for (const file of skillFiles(home)) {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === skill) fs.unlinkSync(file);
  }
}

export function installIntegrations() {
  const targets = skillFiles(os.homedir());
  for (const file of targets) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, skill);
  }
  const config = writeDefaultConfig();
  const mcpConfig = path.join(path.dirname(config), "mcp-config.json");
  fs.writeFileSync(mcpConfig, JSON.stringify({ promptx: { command: "promptx", args: ["mcp"] } }, null, 2) + "\n");
  return { config, mcpConfig, skills: targets };
}
