# pi

input 扩展读取当前分支文本，复用 ctx.model 和 ctx.modelRegistry.complete；旧版尝试宿主已装 pi-ai SDK。共享 CLI 的 prepare 和 accept 负责改写指令与证据校验。认证不传给 CLI，图片保留。失败时发送原文并显示提示、记录 fallback。不重复处理扩展注入消息。重启加载；查看 promptx audit --tail 1。
