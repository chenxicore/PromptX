import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";

// Resolve quoted and bare table names with the same parser as the full document.
function isProviderHeader(line, name) {
  if (!/^\s*\[/.test(line)) return false;
  try {
    const section = parse(line).model_providers;
    return section && Object.hasOwn(section, name) && Object.keys(section[name]).length === 0;
  } catch { return false; }
}

export function editProvider(text, client, enabled) {
  const expected = parse(text);
  const provider = expected.model_providers?.[client.providerName];
  if (!provider) throw new Error("codex_provider_missing");
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => isProviderHeader(line, client.providerName));
  if (start < 0) throw new Error("codex_unsupported_provider_layout");
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const values = {
    base_url: enabled ? client.localBase : client.originalBase,
    supports_websockets: enabled ? false : client.originalWebsockets
  };
  for (const [key, value] of Object.entries(values)) {
    const match = new RegExp("^\\s*(?:" + key + "|'" + key + "'|\"" + key + "\")\\s*=");
    const index = lines.findIndex((line, i) => i > start && i < end && match.test(line));
    if (value == null) {
      delete provider[key];
      if (index >= 0) { lines.splice(index, 1); end--; }
    } else {
      provider[key] = value;
      const replacement = key + " = " + JSON.stringify(value);
      if (index < 0) { lines.splice(start + 1, 0, replacement); end++; }
      else {
        const comment = lines[index].match(/(\s+#[^\r\n]*)$/)?.[1] || "";
        lines[index] = replacement + comment;
      }
    }
  }
  const result = lines.join(text.includes("\r\n") ? "\r\n" : "\n");
  if (!isDeepStrictEqual(parse(result), expected)) throw new Error("codex_config_validation_failed");
  return result;
}
