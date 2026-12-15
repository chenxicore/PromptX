import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { gatewayHealth, gatewayStatePath, readGatewayState, startGateway, installGateway, uninstallGateway } from "../src/gateway-install.mjs";
import { installAutomatic, uninstallAutomatic } from "../src/auto-install.mjs";
import { historyFile } from "../src/recent-history.mjs";
import { describeGatewayBlock } from "../src/gateway-rewrite.mjs";

const label = "com.chenxicore.promptx.gateway";
function loginItem() {
  return path.join(os.homedir(), "Library", "LaunchAgents", label + ".plist");
}

function configureLogin(enabled) {
  const file = loginItem();
  if (!enabled) return fs.rmSync(file, { force: true });
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const args = [process.execPath, path.resolve(process.argv[1]), "gateway"];
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    '<key>Label</key><string>' + label + '</string><key>ProgramArguments</key><array>' +
    args.map(v => '<string>' + escape(v) + '</string>').join("") +
    '</array><key>RunAtLoad</key><true/></dict></plist>\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, plist, { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
}

async function control(state, endpoint, payload) {
  const response = await fetch("http://127.0.0.1:" + state.port + "/" + state.token + "/control/" + endpoint, {
    method: payload ? "POST" : "GET", headers: { "content-type": "application/json" },
    body: payload && JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(50000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "settings_update_failed");
  return result;
}

async function perform({ action, payload }) {
  if (action === "remove") {
    await uninstallGateway();
    configureLogin(false);
    uninstallAutomatic();
    return { connected: false, notice: "已恢复直连并移除接入。退出后可将 PromptX 移到废纸篓。" };
  }
  let state = fs.existsSync(gatewayStatePath()) ? readGatewayState() : null;
  if (action === "history") {
    const file = state && historyFile(state.auditPath);
    return { records: file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [] };
  }
  if (action === "connect") {
    const login = !state || state.stopped || fs.existsSync(loginItem());
    await installGateway({ startup: false });
    state = readGatewayState();
    try {
      installAutomatic();
      if (login) configureLogin(true);
    } catch (error) {
      await uninstallGateway();
      throw error;
    }
  }
  if (!state || state.stopped) return { connected: false };
  if (state.executable !== process.execPath || state.args?.[0] !== path.resolve(process.argv[1])) {
    return { connected: false, notice: "应用位置已更改，请重新接入客户端。" };
  }
  if (!await gatewayHealth(state)) await startGateway();
  if (action === "login") configureLogin(payload.enabled === true);
  if (action === "save") await control(state, "settings", payload);
  if (action === "test") {
    const result = await control(state, "test-model", payload);
    return { notice: "测试通过 · " + result.model + " · " + result.elapsed_ms + " ms" };
  }
  const settings = await control(state, "settings");
  const warning = settings.pendingEnable.length || settings.pendingRestore.length;
  return { ...settings, connected: true, login: fs.existsSync(loginItem()), port: state.port,
    notice: warning || action === "save" || action === "connect" ? settings.message : "" };
}

export async function desktop(input) {
  try { return await perform(input); }
  catch (e) {
    const messages = {
      keychain_operation_failed: "无法访问 macOS 钥匙串，请解锁后重试。",
      optimizer_api_key_required: "请填写 API Key。",
      invalid_optimizer_endpoint: "请检查模型服务地址。",
      optimizer_model_required: "请填写模型名称。",
      optimizer_endpoint_would_loop: "请使用上游模型地址，避免请求转回本机。",
      client_restore_pending: "部分客户端尚未恢复直连，请检查配置文件权限，暂时保留应用。",
      EADDRINUSE: "本机网关端口被占用，请关闭冲突的服务后重试。"
    };
    const reason = e.code || e.message;
    return { error: messages[reason] || (/^client_model_/.test(reason) ? describeGatewayBlock(reason) :
      "操作失败，请检查客户端配置、目录权限和本地服务状态。") };
  }
}
