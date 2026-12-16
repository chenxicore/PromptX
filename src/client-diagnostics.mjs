import fs from "node:fs";
import path from "node:path";
import { autoStatus } from "./auto-install.mjs";
import { gatewayHealth, readGatewayState } from "./gateway-install.mjs";
import { recentPiActivity } from "./recent-history.mjs";
import { getConfig } from "./config.mjs";

const WINDOW_MS = 5 * 60 * 1000;
const result = (status, detail, action, tone = "check") => ({ status, detail, action, tone });

function checkSetup(entry, state) {
  const name = entry.client;
  const claude = name === "claude";
  const client = state.clients?.[name];
  const hook = claude ? (entry.eventHook ? " · 已配置输入钩子" : " · 未识别输入钩子") : "";
  if (name === "pi") {
    if (state.enabled === false || state.clientEnabled?.pi === false)
      return result("已关闭", "Pi 的自动优化未开启。", "检查总开关和 Pi 开关。", "idle");
    if (!entry.installed) return result("未找到扩展", "没有检测到 PromptX 扩展。", "检查 Pi 的扩展目录，安装后重开 Pi。", "idle");
    return;
  }
  if (entry.error) return result("配置无法读取", "请检查配置文件格式和读取权限。", "检查 Claude Code 的 settings.json 和 hooks 配置。");
  if (!fs.existsSync(entry.file)) return result("未找到配置", "当前用户目录下未找到客户端配置。", "确认启动 Claude Code 的用户及其配置目录。");
  if (!client?.file || !state.routes?.[name]?.upstream)
    return result("未登记路由", "网关没有完整的客户端记录" + hook, "确认安装时可读取 settings.json 和 ANTHROPIC_BASE_URL，再检查接入配置。");
  if (path.relative(client.file, entry.file) !== "")
    return result("配置目录不一致", "网关记录与当前用户的配置目录不同。", "核对 Claude Code 与 PromptX 使用的 CLAUDE_CONFIG_DIR。");
  if (state.pendingRestore?.includes(name)) return result("等待恢复直连", "网关仍在尝试恢复客户端地址。", "检查配置文件是否可写，稍后重新检测。");
  if (state.enabled === false) return result("总开关关闭", "当前暂停自动优化。", "在优化设置中开启自动优化，再重开客户端。", "idle");
  if (state.clientEnabled?.[name] === false) return result("客户端已关闭", "当前客户端未启用自动优化。", "开启 Claude Code 开关，再完全退出并重开 Claude Code。", "idle");
  if (state.pendingEnable?.includes(name)) return result("接入待完成", "网关未能应用接入设置" + hook, "核对 Claude Code 的地址和配置写入权限，处理后重试客户端开关。");
  const expected = "http://127.0.0.1:" + state.port + "/" + state.token + "/" + name;
  if (!entry.installed || client.localBase !== expected)
    return result("地址未匹配", (claude ? "ANTHROPIC_BASE_URL" : "base_url") + " 与当前网关不匹配" + hook,
      "检查 Claude Code 的模型地址和配置来源，确认是否有其他工具切换地址。");
  if (claude) {
    if (!entry.eventHook) return result("缺少输入钩子", "网关地址匹配，未识别 UserPromptSubmit 配置。",
      "检查 Claude Code 的 UserPromptSubmit 配置，确认已安装新版 PromptX 钩子。");
    try {
      const settings = JSON.parse(fs.readFileSync(entry.file, "utf8").replace(/^\uFEFF/, ""));
      if (settings.disableAllHooks === true) return result("钩子已禁用", "用户配置中 disableAllHooks 已开启。", "请确认当前环境是否允许 Claude Code 使用输入钩子。");
      const hooks = settings.hooks.UserPromptSubmit.flatMap(group => group.hooks || []);
      const commands = hooks.filter(h => h.type === "command" && /\bsubmission-event --client claude\b/.test(h.command));
      const normalize = value => path.resolve(value).replaceAll("\\", "/").toLowerCase();
      const target = h => h.command.match(/^"([^"]+)"|^(\S+)/)?.slice(1).find(Boolean);
      if (!commands.length || (process.platform === "win32" && state.executable && !state.args?.length &&
          !commands.some(h => target(h) && normalize(target(h)) === normalize(state.executable))))
        return result("钩子命令待核对", "未匹配到当前网关程序的输入钩子命令。", "检查钩子是否指向当前安装目录的 promptx.exe。");
    } catch { return result("钩子无法读取", "无法核对输入钩子。", "检查 settings.json 中的 UserPromptSubmit 配置。"); }
    if (entry.legacyHook) return result("存在旧版钩子", "同时检测到新旧两种 PromptX 钩子。", "核对 UserPromptSubmit 中的旧版 PromptX 命令。");
  }
}

function activityResult(name, trace, since) {
  const claude = name === "claude";
  if (!trace) return result("仅配置匹配", "无法读取分客户端的运行情况。", "请核对网关版本。Windows 升级后请保持设置窗口打开，等待网关空闲切换。", "idle");
  const seen = key => Number.isSafeInteger(trace[key]) && trace[key] >= since;
  const last = (...keys) => Math.max(0, ...keys.map(k => seen(k) ? trace[k] : 0));
  const success = last("kept", "edited");
  const retry = "在 Claude Code 新会话手动发一句话，等候刷新或点「重新检测」。";
  if (last("missingPromptId") > last("hook", "edited", "kept"))
    return result("输入事件缺少标识", "已收到输入钩子报告，缺少 prompt_id。", "请核对 Claude Code 版本及钩子事件格式。");
  if (last("blocked") && last("blocked") >= success) return result("请求被拦截", "网关记录了请求处理或改写失败。", "请在本地审计日志中查看同时段的拦截原因和重试记录。");
  if (last("connectionError", "rejected") && last("connectionError", "rejected") >= last("accepted", "edited", "kept"))
    return result("上游请求异常", last("connectionError") > last("rejected") ? "连接任务模型服务失败。" : "改写后的请求收到非 2xx 响应。", "检查任务模型服务的连接和返回状态。");
  if (success) {
    const kept = last("kept") >= last("edited");
    const accepted = last("accepted") >= success;
    return result(kept ? "已优化 · 保留原文" : "已改写", "检测到主动输入和改写完成" + (accepted ? "，上游返回成功。" : "。"),
      "本时段内有 Claude Code 消息完成优化。可在「优化记录」核对具体消息。", "ok");
  }
  if (seen("matched")) return result("已匹配输入", "已识别主动输入，暂未看到新的改写结果。", "等待本次回复完成后重新检测。", "idle");
  if (claude && seen("hook") && !seen("request"))
    return result("仅收到输入事件", "已收到输入钩子事件，未观察到模型请求。", "检查 Claude Code 实际加载的模型地址和启动环境。");
  if (!seen("request")) return result("等待验证", "配置匹配，时段内未观察到模型请求。", retry, "idle");
  if (claude && !seen("hook"))
    return result("未见输入事件", "网关收到模型请求，未观察到有效输入钩子事件。", "请用手动输入复测。若仍无事件，检查 UserPromptSubmit 是否执行及其命令路径。");
  if (seen("unmatched")) return result("输入未匹配", "有请求未匹配到主动输入，可能含后台请求。", "单独在 Claude Code 新会话手动发送一条消息，检查会话、内容及事件时间是否匹配。");
  return result("已收到请求", "未确认主动输入，后台请求也会经过网关。", retry, "idle");
}

function piResult(trace) {
  if (!trace) return result("日志不可读", "无法读取 Pi 的本地处理记录。", "检查审计日志是否可读。");
  if (trace.blocked && trace.blocked >= Math.max(trace.edited || 0, trace.kept || 0))
    return result("请求被拦截", "扩展报告改写失败。", "请在本地审计日志中查看 Pi 的拦截原因和重试记录。");
  if (trace.edited || trace.kept)
    return result((trace.kept || 0) >= (trace.edited || 0) ? "已优化 · 保留原文" : "已改写",
      "扩展已处理输入，任务请求由 Pi 自行发送。", "可在「优化记录」查看原文和改写结果。", "ok");
  return result("等待验证", "检测到扩展文件，暂未看到 Pi 的处理记录。", "在 Pi 里手动发一句话，若仍无记录，请检查扩展是否加载。", "idle");
}

const steps = { request: "请求", hook: "输入钩子", missingPromptId: "缺少输入标识", matched: "输入匹配",
  unmatched: "未匹配", edited: "改写", kept: "保留原文", blocked: "拦截", accepted: "上游成功",
  rejected: "上游异常", connectionError: "连接失败" };

function addStages(report, { name, setup, trace }) {
  const pi = name === "pi";
  const cell = (key, label, tone = "idle") => {
    report[name + key] = label;
    report[name + key + "Tone"] = tone;
  };
  cell("Setup", setup?.status || (pi ? "扩展已安装" : "配置匹配"), setup?.tone || "ok");
  const empty = trace ? "未观察到" : "暂无数据";
  const activity = trace || {};
  const last = (...keys) => Math.max(0, ...keys.map(key => activity[key] || 0));
  const events = Object.keys(activity);
  report[name + "At"] = String(last(...events));
  report[name + "Evidence"] = trace ? events.map(key => steps[key]).join("、") || "无" : "暂无数据";
  if (pi) cell("Request", "扩展处理", "info");
  else if (activity.request) cell("Request", "已收到", "ok");
  else cell("Request", empty);
  if (pi && events.length) cell("Input", "已记录", "ok");
  else if (last("missingPromptId") > last("matched", "hook")) cell("Input", "缺少标识", "check");
  else if (activity.matched) cell("Input", "已匹配", "ok");
  else if (activity.unmatched && name === "claude" && !activity.hook) cell("Input", "未见钩子", "check");
  else if (activity.unmatched) cell("Input", "未匹配", "check");
  else if (activity.hook) cell("Input", "已上报", "info");
  else cell("Input", empty);
  const success = last("edited", "kept");
  if (activity.blocked && activity.blocked >= success) cell("Rewrite", "已拦截", "check");
  else if (success) cell("Rewrite", activity.kept === success ? "保留原文" : "已改写", "ok");
  else cell("Rewrite", empty);
  const response = last("accepted", "rejected", "connectionError");
  if (pi) cell("Response", "由 Pi 发送", "info");
  else if (!response || response < last("edited", "kept", "blocked")) cell("Response", empty);
  else if (response === activity.connectionError) cell("Response", "连接失败", "check");
  else if (response === activity.rejected) cell("Response", "响应异常", "check");
  else cell("Response", "响应成功", "ok");
}

function piActivity(files, since, now) {
  const merged = {};
  let unreadable = false;
  for (const file of new Set(files.filter(Boolean))) {
    const trace = recentPiActivity(file, since, now);
    if (!trace) { unreadable = true; continue; }
    for (const [key, time] of Object.entries(trace)) merged[key] = Math.max(merged[key] || 0, time);
  }
  return unreadable && !Object.keys(merged).length ? null : merged;
}

export function diagnosticReport(entries, state, { health, live, since, now = Date.now(), auditPath } = {}) {
  const recheck = Number.isSafeInteger(since) && since <= now && since >= now - WINDOW_MS;
  const start = recheck ? since : now - WINDOW_MS;
  const version = typeof health?.version === "string" && /^\d+\.\d+\.\d+$/.test(health.version) ? " v" + health.version : "";
  const gateway = !state ? "网关配置不可用" : !health ? "网关未连接" :
    "网关" + version + (health.enabled ? " 在线" : " 已暂停") + (live?.activity ? "" : " · 仅配置检查");
  const report = { gateway, period: recheck ? "打开排查窗口后" : "最近 5 分钟" };
  const settings = { ...state, ...live, clients: state?.clients, enabled: health?.enabled ?? state?.enabled };
  for (const name of ["claude", "codex", "pi"]) {
    const entry = entries.find(item => item.client === name);
    // auto-status lists Codex's legacy hooks file. Routing uses the adjacent TOML.
    const config = name === "codex" && entry ? { ...entry, file: path.join(path.dirname(entry.file), "config.toml"), error: undefined } : entry;
    const setup = !state || !entry ? result("无法检查", "缺少可用的网关配置。", "请检查 PromptX 是否安装完整。") :
      checkSetup(config, settings);
    const source = name === "pi" ? piActivity([auditPath, state?.auditPath], start, now) : live?.activity?.[name];
    const trace = source && Object.fromEntries(Object.keys(steps).filter(key =>
      Number.isSafeInteger(source[key]) && source[key] >= start).map(key => [key, source[key]]));
    addStages(report, { name, setup, trace });
    const check = setup || (name === "pi" ? piResult(trace) : activityResult(name, trace, start));
    report[name + "Status"] = check.status;
    report[name + "Detail"] = check.detail;
    report[name + "Tone"] = check.tone;
    report[name + "Action"] = name === "codex" && !setup && ["请求被拦截", "上游请求异常", "仅配置匹配", "已匹配输入"].includes(check.status) ? check.action :
      name === "codex" ? (check.tone === "ok" ? "可在「优化记录」核对具体消息。" :
      setup ? "检查 Codex 开关、当前配置目录及模型提供方的地址。" :
      "在 Codex 新会话中手动发送消息，查看输入是否匹配。") : check.action;
    if (name === "claude") report.action = check.action;
  }
  if (state && !health) report.codexAction = report.claudeAction = report.action = "请在优化设置右上角检查本地服务连接，连接成功后重新检测。";
  return report;
}

export async function diagnoseClients({ since } = {}) {
  let state;
  try { state = readGatewayState(); }
  catch { return diagnosticReport([], null); }
  const health = await gatewayHealth(state);
  let live;
  if (health) {
    try {
      const url = "http://127.0.0.1:" + state.port + "/" + state.token + "/control/diagnostics";
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
      if (response.ok) live = await response.json();
    } catch { /* Older or unavailable gateways still allow a configuration check. */ }
  }
  return diagnosticReport(autoStatus(), state, { health, live, since, auditPath: getConfig().auditPath });
}
