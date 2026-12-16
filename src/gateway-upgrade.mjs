import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { gatewayStatePath, readGatewayState, gatewayHealth, startGateway, resumeGateway } from "./gateway-install.mjs";

// Pre-0.5.27 gateways only have a forced stop. Require a quiet loopback listener
// across multiple samples. Unknown OS output and lingering keep-alives defer.
export function quietListener(output, port) {
  const local = "127.0.0.1:" + port;
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(row => row[1] === local);
  return rows.some(row => row[3] === "LISTENING") &&
    rows.every(row => ["LISTENING", "TIME_WAIT", "FIN_WAIT_2"].includes(row[3]));
}

async function legacyIdle(port) {
  if (process.platform !== "win32") return false;
  const tool = path.join(process.env.SystemRoot, "System32", "netstat.exe");
  for (let i = 0; i < 3; i++) {
    if (i) await delay(250);
    const check = spawnSync(tool, ["-an", "-p", "TCP"], { windowsHide: true, encoding: "utf8", timeout: 1500 });
    if (check.status !== 0 || !quietListener(check.stdout, port)) return false;
  }
  return true;
}

async function releaseListener(state, graceful) {
  const url = "http://127.0.0.1:" + state.port + "/" + state.token + "/control/" + (graceful ? "upgrade" : "stop");
  const response = await fetch(url, { method: "POST", headers: { connection: "close" },
    redirect: "error", signal: AbortSignal.timeout(3000) });
  const body = await response.json();
  if (response.status === 409 && body.error === "gateway_busy") return false;
  if (!response.ok || !body.stopping) throw new Error("gateway_upgrade_stop_failed");
  return true;
}

// A legacy stop restores direct client URLs and turns off optimization. Bring
// the listener back first, then restore the previous choice, even after a
// partial stop. Never use gateway-start unconditionally: that enables editing.
async function recover(file, state, services) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (services.read(file).instance !== state.instance) throw new Error("gateway_instance_changed");
      await services.start(file);
      let live = await services.health(state, true);
      if (live && state.enabled && !live.enabled) {
        await services.resume(file);
        live = await services.health(state, true);
      }
      if (live && live.enabled === (state.enabled !== false)) return live;
    } catch (error) {
      if (attempt === 2) throw error;
    }
    await delay(250);
  }
  throw new Error("gateway_upgrade_recovery_failed");
}

export async function upgradeGateway(version, file = gatewayStatePath(), overrides = {}) {
  const services = { read: readGatewayState, health: gatewayHealth, start: startGateway,
    resume: resumeGateway, idle: legacyIdle, release: releaseListener, executable: process.execPath, ...overrides };
  const state = services.read(file);
  const current = await services.health(state, true);
  const status = live => ({ running: true, version: live.version, enabled: live.enabled,
    pending: live.version !== version });
  if (!current) {
    await services.start(file);
    const started = await services.health(state, true);
    if (!started) throw new Error("gateway_upgrade_offline");
    return status(started);
  }
  if (current.version === version) return status(current);
  const pending = status(current);
  if (path.relative(state.executable, services.executable) || state.args?.length ||
      state.stopped || current.enabled !== (state.enabled !== false) ||
      state.pendingRestore?.length || state.pendingEnable?.length) return pending;
  const graceful = current.idleUpgrade === true;
  if (!graceful && !await services.idle(state.port)) return pending;
  if (JSON.stringify(services.read(file)) !== JSON.stringify(state)) return pending;

  let released = false;
  try {
    released = await services.release(state, graceful);
    if (!released) return pending;
  } catch (error) {
    // A legacy stop can change settings before returning a conflict.
    const after = services.read(file);
    if (!after.stopped && after.enabled === state.enabled && await services.health(state, true)) throw error;
  }
  // Legacy listeners acknowledge the stop before closing their port.
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    await delay(100);
    const live = await services.health(state, true);
    if (!live || live.version === version || !services.read(file).stopped) break;
  }
  const live = await recover(file, state, services);
  if (released && live.version !== version) throw new Error("gateway_upgrade_version_mismatch");
  return status(live);
}
