import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parse } from "smol-toml";

function launch(command, args, options) {
  return new Promise((resolve, reject) => {
    let program = command, parameters = args;
    const nativeExecutable = process.platform === "win32" ? (process.env.PATH || "").split(path.delimiter).map(directory => path.join(directory, `${command}.exe`)).find(file => fs.existsSync(file)) : undefined;
    if (nativeExecutable) program = nativeExecutable;
    else if (process.platform === "win32") {
      const quoted = [command, ...args].map(value => `'${value.replaceAll("'", "''")}'`).join(" ");
      const script = `[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Text.UTF8Encoding]::new($false); & ${quoted}; exit $LASTEXITCODE`;
      program = "powershell.exe";
      parameters = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
    }
    const env = { ...process.env, PROMPTX_INTERNAL: "1" };
    delete env.CLAUDECODE;
    const child = spawn(program, parameters, { cwd: options.cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32") spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill("SIGKILL");
      const error = new Error("native_client_timeout"); error.code = "native_client_timeout"; reject(error);
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { if (output.length < 2000000) output += chunk; });
    child.stderr.resume();
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.stdin.on("error", () => {});
    child.on("close", code => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code === 0) return resolve(output);
      const error = new Error("native_client_failed"); error.code = "native_client_failed";
      try {
        const result = JSON.parse(output);
        if (Number.isInteger(result.api_error_status)) error.code = `native_client_http_${result.api_error_status}`;
      } catch { /* stderr and response content deliberately excluded */ }
      reject(error);
    });
    child.stdin.end(options.input);
  });
}

export async function callNativeModel(input, request, config) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "promptx-native-"));
  try {
    const options = { cwd: directory, input: request.user, timeoutMs: config.rewriteTimeoutMs || 40000 };
    if (input.client === "claude") {
      const args = ["-p", "--output-format", "json", "--tools=", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--system-prompt", request.system];
      if (input.model) args.push("--model", input.model);
      const output = JSON.parse(await launch("claude", args, options));
      if (output.is_error) throw new Error("native_failed");
      return { text: output.result, model: input.model || "client_default" };
    }
    const outputFile = path.join(directory, "rewrite.json");
    const args = ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--disable", "hooks", "--disable", "plugins", "--disable", "shell_tool", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-c", `developer_instructions=${JSON.stringify(request.system)}`, "-o", outputFile, "-"];
    if (input.model) args.push("--model", input.model);
    const root = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    try {
      const settings = parse(fs.readFileSync(path.join(root, "config.toml"), "utf8"));
      for (const name of Object.keys(settings.mcp_servers || {})) args.push("-c", `mcp_servers.${JSON.stringify(name)}.enabled=false`);
    } catch { /* CLI reports an invalid config without exposing its content */ }
    await launch("codex", args, { ...options, input: `${request.system}\n\n${request.user}` });
    return { text: fs.readFileSync(outputFile, "utf8"), model: input.model || "client_default" };
  } finally {
    if (path.dirname(directory) === os.tmpdir() && path.basename(directory).startsWith("promptx-native-")) fs.rmSync(directory, { recursive: true, force: true });
  }
}
