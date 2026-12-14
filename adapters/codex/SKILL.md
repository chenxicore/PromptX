---
name: promptx-optimizer
description: Inspect or troubleshoot PromptX automatic prompt optimization, or preview a prompt when explicitly requested.
---

PromptX replaces user text before the task model receives it. Codex and Claude Code route inference requests through a local replacement gateway; pi uses an input extension. Rewriting or validation failure blocks the request instead of sending the original. Run `promptx auto-status` to inspect client routing and `promptx audit --tail 1` to review original text, replacement, and delivery. The rewrite call sends the original prompt to the configured upstream model and may appear as a separate gateway request. Manual preview: `promptx rewrite --client codex` or `promptx rewrite --client claude` with JSON containing user_prompt and messages.
