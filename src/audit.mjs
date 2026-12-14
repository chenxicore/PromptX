import fs from "node:fs";
import path from "node:path";
import { isSubmission, refreshHistory } from "./recent-history.mjs";

export function writeAudit(config, event) {
  if (!config.auditPath) return;
  try {
    fs.mkdirSync(path.dirname(config.auditPath), { recursive: true });
    fs.appendFileSync(config.auditPath, JSON.stringify({ timestamp: new Date().toISOString(), ...event }) + "\n");
    if (isSubmission(event)) refreshHistory(config.auditPath);
  } catch (error) {
    console.error(`[promptx] audit write failed: ${error.message}`);
  }
}
