// Match whole technical tokens. A substring match would accept --port-old
// for --port, or a different file with the same path prefix.
const PATH = /(?:[A-Za-z]:[\\/]|\\\\|(?:\.{1,2}|~)?\/|(?<![\w.-])[\w.-]+[\\/])[\w.@%+~\\/\u4e00-\u9fff-]+/gu;
const PARAMETER = /(?<![\w.-])(?:--[A-Za-z][\w.-]*|-[a-zA-Z]\b)(?:=(?:"[^"\n]*"|'[^'\n]*'|[\w.:@%+~\\/-]+)|[ \t]+(?:"[^"\n]*"|'[^'\n]*'|[-+]?[\w.:@%+~\\/]+(?:-[\w.]+)*))?|(?<![\w.-])[A-Za-z_][\w.-]*=(?:"[^"\n]*"|'[^'\n]*'|[-+\w.:@%~/\\]+)/gu;
const QUANTITY = /[-+]?\d+(?:\.\d+)*(?:\s*(?:毫秒|秒钟?|分钟|小时|天|次|个|条|%|％|ms\b|[smh]\b|[kmgt]i?b\b))?/giu;
const EXPLICIT = /(?:只(?:输出|返回|修改|分析|解释|允许|读|能)|仅(?:限|允许|修改|输出|返回)|必须|务必|不要|不得|不能|禁止|不允许|不建议|不可以|不超过|不低于|不少于|不高于|不多于|不(?:发|修改|改动|部署|上传|提交)|别(?:发|修改|改动|部署|上传|提交)|至少|至多|最多|最少|严禁|不可|不准)[^，。；！？,!?;\n]+|\b(?:do not|must(?: not)?|never|only|at most|at least)\s+[^,;!?\n]+/giu;
const FENCE = /\x60{3}[\s\S]*?\x60{3}/g;

function values(text) {
  const paths = [];
  const unquoted = text.replace(/(["'“])((?:[A-Za-z]:[\\/]|\\\\|\.{0,2}\/|~\/)[^"'\n”]+)["'”]/gu, (_, quote, path) => {
    paths.push(path);
    return " ";
  });
  for (const path of unquoted.match(PATH) || []) {
    const value = path.replace(/\.$/, "").replace(/(\.[a-zA-Z0-9]+)[\u4e00-\u9fff]+$/u, "$1");
    if (!/^\d+[\\/]+$/.test(value)) paths.push(value);
  }
  return {
    numeric_constraint_lost: (text.match(QUANTITY) || []).map(v => v.replace(/\s/g, "").replace("秒钟", "秒").replace("％", "%")),
    path_constraint_lost: paths,
    parameter_constraint_lost: (text.match(PARAMETER) || []).map(v => v.replace(/\.$/, "").replace(/^(-{1,2}[\w.-]+)[ \t]+/, "$1="))
  };
}

// A compact checklist costs less than another round trip for dense requests.
// Do not duplicate whole passages or the contents of protected code blocks.
export function priorityLiterals(prompt) {
  const prose = prompt.replace(FENCE, " ");
  const { numeric_constraint_lost: numbers, path_constraint_lost: paths, parameter_constraint_lost: params } = values(prose);
  const tokens = [...new Set([...params, ...paths, ...numbers])];
  if (tokens.length < 2) return [];
  return tokens.filter(token => token.length <= 60).slice(0, 6);
}

function missingValues(expected, actual) {
  const counts = new Map();
  for (const value of actual) counts.set(value, (counts.get(value) || 0) + 1);
  return expected.filter(value => {
    if (!counts.get(value)) return true;
    counts.set(value, counts.get(value) - 1);
    return false;
  });
}

export function explicitConstraints(text) {
  return text.split(/\.(?:\s|$)/).flatMap(sentence => sentence.match(EXPLICIT) || []).map(value => value.trim());
}

// Deliberately small equivalence classes. Do not discard negation, quantifiers,
// identifiers or arbitrary words to improve a similarity score.
function normalized(text) {
  return text.replace(/(?:尽可能|尽量|最)(?:简单|简洁|精简)的?(?:示例)?代码(?:示例)?/gu, "最简单的代码")
    .replace(/(?:根本原因|根因)/gu, "根因")
    .replace(/(?:不要|不得|禁止|不允许|严禁|不准)/gu, "禁止")
    .replace(/(?:改动|修改|更改|编辑|改)(?=代码)/gu, "修改")
    .replace(/(?:仅允许|只允许|只能)/gu, "只能")
    .replace(/(?:务必|必须)/gu, "必须")
    .replace(/(?:至多|最多|不超过|不多于|不高于)/gu, "最多")
    .replace(/(?:至少|最少|不少于|不低于)/gu, "至少")
    .replace(/(\d)[ \t]+(?=毫秒|秒|分钟|小时|次|个|条|%)/gu, "$1")
    .replace(/([一-鿿])\s+(?=[一-鿿])/gu, "$1");
}

export function retainsConstraint(text, quote) {
  if (!quote) return false;
  const technical = values(quote);
  for (const [key, tokens] of Object.entries(technical)) {
    if (tokens.length && missingValues(tokens, values(text)[key]).length) return false;
  }
  if (quote.includes("\x60")) return text.includes(quote);
  const target = normalized(text);
  const wanted = normalized(quote);
  let index = target.indexOf(wanted);
  while (index !== -1) {
    if (!/(?:不|无需|取消|并非|禁止|避免|不用|不必|不要|not)\s*$/iu.test(target.slice(Math.max(0, index - 8), index))) return true;
    index = target.indexOf(wanted, index + 1);
  }
  return false;
}

export function findMissing(original, text, historical) {
  const missing = {};
  const expected = values(original.replace(FENCE, " "));
  const actual = values(text.replace(FENCE, " "));
  for (const [key, tokens] of Object.entries(expected)) {
    const lost = missingValues(tokens, actual[key]);
    if (lost.length) missing[key] = lost;
  }
  const prose = original.replace(FENCE, " ");
  const explicit = [...explicitConstraints(prose), ...(prose.match(/\x60[^\x60]+\x60/g) || [])];
  const lost = explicit.filter(value => value && !retainsConstraint(text, value));
  if (lost.length) missing.explicit_constraint_lost = lost;
  const history = historical.filter(value => !retainsConstraint(text, value));
  if (history.length) missing.historical_constraint_lost = history;
  const blocks = original.match(FENCE) || [];
  const outputBlocks = text.match(FENCE) || [];
  if (blocks.length && (blocks.length !== outputBlocks.length || blocks.some((block, index) => outputBlocks[index] !== block))) missing.code_block_changed = ["保留所有原始代码块"];
  return missing;
}

export function protectBlocks(prompt) {
  const blocks = [];
  if (prompt.includes("[[PX_CODE_")) return { prompt, blocks };
  const masked = prompt.replace(FENCE, block => "[[PX_CODE_" + blocks.push(block) + "]]");
  return { prompt: masked, blocks };
}

export function restoreBlocks(text, blocks) {
  if (!blocks.length) return text;
  let count = 0;
  let valid = true;
  const restored = text.replace(/\[\[PX_CODE_(\d+)\]\]/g, (_, id) => {
    if (id !== String(++count)) valid = false;
    return blocks[count - 1] || "";
  });
  return valid && count === blocks.length && !restored.includes("[[PX_CODE_") ? restored : null;
}
