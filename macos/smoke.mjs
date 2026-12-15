import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const [app, version] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "PromptX check "));
const exe = path.join(app, "Contents/MacOS/node");
const cli = path.join(app, "Contents/Resources/promptx.cjs");
const env = { HOME: dir, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: os.tmpdir() };
const run = (args, input) => execFileSync(exe, [cli, ...args], {
  env, cwd: dir, input, timeout: 35000, encoding: "utf8"
});
function desktop(action, payload) {
  const data = JSON.parse(run(["mac-desktop"], JSON.stringify({ action, payload })));
  assert.ok(!data.error, action + " " + data.error);
  return data;
}
const codex = path.join(dir, ".codex/config.toml");
const claude = path.join(dir, ".claude/settings.json");
const pi = path.join(dir, ".pi/agent/extensions/promptx-auto.ts");
const startup = path.join(dir, "Library/LaunchAgents/com.chenxicore.promptx.gateway.plist");
for (const file of [codex, claude, pi]) fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(codex, 'model_provider="demo"\n[model_providers.demo]\nbase_url="https://example.invalid/v1"\n');
fs.writeFileSync(claude, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" } }));
fs.writeFileSync(path.join(dir, ".pi/agent/settings.json"), "{}");
assert.equal(run(["--version"]).trim(), version);
assert.equal(desktop("status").connected, false);
try {
  const first = desktop("connect");
  assert.ok(first.connected && !first.enabled && first.login);
  assert.deepEqual(first.clients.sort(), ["claude", "codex", "pi"]);
  execFileSync("/usr/bin/plutil", ["-lint", startup]);
  assert.ok(fs.readFileSync(pi, "utf8").includes("promptx.cjs"));
  assert.ok(desktop("save", { enabled: true }).enabled);
  assert.ok(fs.readFileSync(codex, "utf8").includes("127.0.0.1"));
  assert.ok(JSON.parse(fs.readFileSync(claude)).env.ANTHROPIC_BASE_URL.startsWith("http://127.0.0.1"));
  assert.equal(desktop("save", { clientEnabled: { claude: false } }).clientEnabled.claude, false);
  assert.equal(JSON.parse(fs.readFileSync(claude)).env.ANTHROPIC_BASE_URL, "https://example.invalid");
  assert.equal(desktop("login", { enabled: false }).login, false);
  assert.deepEqual(desktop("history").records, []);
  assert.ok(!desktop("save", { enabled: false }).enabled);
  assert.ok(fs.readFileSync(codex, "utf8").includes("https://example.invalid/v1"));
  assert.ok(!desktop("remove").connected);
  assert.ok(!fs.existsSync(pi) && !fs.existsSync(startup));
  assert.ok(!JSON.parse(fs.readFileSync(claude)).hooks);
  console.log("PASS gateway, three clients, startup, switches, direct routing and removal");
} finally {
  if (fs.existsSync(path.join(dir, "Library/Application Support/promptx/gateway.json"))) run(["gateway-stop"]);
}
const ui = spawn(path.join(app, "Contents/MacOS/PromptX"), [], { env, cwd: dir, stdio: "inherit" });
await wait(3500);
assert.equal(ui.exitCode, null);
assert.equal(ui.signalCode, null);
ui.kill();
console.log("PASS native application launch on " + process.arch);
