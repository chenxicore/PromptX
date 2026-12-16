import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import test from "node:test";
import { once } from "node:events";
import { quietListener, upgradeGateway } from "../src/gateway-upgrade.mjs";
import { createGateway } from "../src/gateway-server.mjs";

test("legacy gateways require a known quiet listener on the configured port", () => {
  const rows = "TCP 127.0.0.1:9876 0.0.0.0:0 LISTENING\r\n";
  assert.equal(quietListener("", 9876), false);
  assert.equal(quietListener(rows, 9876), true);
  for (const state of ["ESTABLISHED", "SYN_RECEIVED", "CLOSE_WAIT", "UNKNOWN", "TIME_WAIT"]) {
    assert.equal(quietListener(rows + "TCP 127.0.0.1:9876 127.0.0.1:54321 " + state, 9876), state === "TIME_WAIT");
  }
});

test("busy, same version and pending client changes leave the running listener alone", async () => {
  const state = { enabled: true, executable: process.execPath };
  let releases = 0;
  const services = { read: () => state, idle: () => false, release: () => { releases++; },
    health: () => ({ version: "0.5.26", enabled: true }) };
  assert.equal((await upgradeGateway("0.5.26", "unused", services)).pending, false);
  assert.equal((await upgradeGateway("0.5.27", "unused", services)).pending, true);
  state.pendingEnable = ["codex"];
  services.idle = () => true;
  assert.equal((await upgradeGateway("0.5.27", "unused", services)).pending, true);
  assert.equal(releases, 0);
});

test("legacy disconnect during acknowledgement and transient launch failure restore the enabled setting", async () => {
  let state = { instance: "same", executable: process.execPath, enabled: true };
  let live = { version: "0.5.25", enabled: true };
  let tries = 0;
  const result = await upgradeGateway("0.5.27", "unused", {
    read: () => state, idle: () => true, health: () => live,
    release() {
      state = { ...state, stopped: true, enabled: false };
      live = undefined;
      throw Error("reset");
    },
    start() {
      if (++tries === 1) throw Error("busy");
      live = { version: "0.5.27", enabled: false };
    },
    resume() { live.enabled = true; }
  });
  assert.equal(tries, 2);
  assert.equal(result.pending, false);
  assert.equal(result.enabled, true);
});

test("idle-only restart rejects busy streams, then preserves client settings without rewriting them", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "px-gateway-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "gateway.json");
  let finish;
  const upstream = http.createServer((req, res) => {
    res.write("one");
    finish = () => res.end("two");
  });
  const listen = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    return "http://127.0.0.1:" + server.address().port;
  };
  const state = { instance: "demo", token: "local", enabled: true, clientEnabled: { claude: false },
    routes: { codex: { upstream: await listen(upstream) } }, optimizer: { mode: "client" } };
  const server = createGateway(state, { stateFile: file });
  const base = await listen(server) + "/local";
  const request = await fetch(base + "/codex/responses", { method: "POST", body: "{}" });
  const restart = () => fetch(base + "/control/upgrade", { method: "POST" });
  assert.equal((await restart()).status, 409);
  assert.equal(fs.existsSync(file), false);
  finish();
  assert.equal(await request.text(), "onetwo");
  assert.equal((await restart()).status, 200);
  assert.equal(server.listening, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...state, stopped: true });
});
