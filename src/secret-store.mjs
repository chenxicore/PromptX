import { spawnSync } from "node:child_process";

const ENTROPY = "PromptX user model credential v1";
const cleartextCache = new Map();

function protectWithDpapi(bytes, action) {
  if (process.platform !== "win32") throw new Error("dpapi_requires_windows");
  const method = action === "protect" ? "Protect" : "Unprotect";
  const script = [
    "Add-Type -AssemblyName System.Security",
    "$encoded = [Console]::In.ReadToEnd().Trim()",
    "$inputBytes = [Convert]::FromBase64String($encoded)",
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')`,
    `$outputBytes = [System.Security.Cryptography.ProtectedData]::${method}($inputBytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($outputBytes))"
  ].join("; ");
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript], {
    input: bytes.toString("base64"), encoding: "utf8", windowsHide: true, maxBuffer: 100000
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) throw new Error("dpapi_operation_failed");
  return Buffer.from(result.stdout.trim(), "base64");
}

export function protectSecret(value) {
  const encrypted = protectWithDpapi(Buffer.from(value, "utf8"), "protect").toString("base64");
  cleartextCache.set(encrypted, value);
  return encrypted;
}
export function unprotectSecret(value) {
  if (cleartextCache.has(value)) return cleartextCache.get(value);
  const cleartext = protectWithDpapi(Buffer.from(value, "base64"), "unprotect").toString("utf8");
  cleartextCache.set(value, cleartext);
  return cleartext;
}
