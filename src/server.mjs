import http from "node:http";
import { randomUUID } from "node:crypto";
import { getConfig } from "./config.mjs";
import { normalizeInput, optimize, validateOptimization } from "./core.mjs";
import { writeAudit } from "./audit.mjs";

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; if (body.length > 2_000_000) reject(new Error("request too large")); });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

function send(response, status, data) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
  response.end(JSON.stringify(data));
}

export function createServer(config = getConfig()) {
  return http.createServer(async (request, response) => {
    if (request.method === "OPTIONS") { response.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization" }); return response.end(); }
    if (request.method === "GET" && request.url === "/healthz") return send(response, 200, { ok: true, version: "0.5.26" });
    if (request.method !== "POST") return send(response, 404, { error: "not_found" });
    try {
      const raw = await readBody(request);
      const payload = raw ? JSON.parse(raw) : {};
      if (request.url === "/v1/optimize") {
        const input = normalizeInput(payload);
        const result = await optimize(input, config);
        writeAudit(config, { type: "optimize", client: input.client, request_id: input.request_id, original_prompt: input.user_prompt, optimized_prompt: result.optimized_prompt, result });
        return send(response, 200, { request_id: input.request_id || randomUUID(), ...result });
      }
      if (request.url === "/v1/validate") {
        const input = normalizeInput(payload);
        return send(response, 200, validateOptimization(input.user_prompt, { optimized_prompt: payload.optimized_prompt }, config));
      }
      return send(response, 404, { error: "not_found" });
    } catch (error) {
      return send(response, 400, { error: "bad_request", message: error.message });
    }
  });
}

export async function startServer(config = getConfig(), port = 8787, host = "127.0.0.1") {
  const server = createServer(config);
  await new Promise((resolve) => server.listen(port, host, resolve));
  console.error(`[promptx] HTTP server listening on http://${host}:${port}`);
  return server;
}
