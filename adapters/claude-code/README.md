# Claude Code

安装后每次 UserPromptSubmit 自动读取当前会话文本，使用已有模型配置改写，结果通过 additionalContext 追加；原文仍保留。不需要新的 Key。遇到账号登录或模型别名时通过本机 claude -p 调用，关闭 Hook、MCP 和工具，并带 PROMPTX_INTERNAL 防递归。无法改写则回退原文并写明 fallback_reason。重启后加载。查看 promptx audit --tail 1。
