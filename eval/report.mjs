import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
const cases = JSON.parse(fs.readFileSync(process.argv.includes("--stress") ? "eval/stress.json" : process.argv.includes("--holdout") ? "eval/holdout.json" : "eval/cases.json", "utf8"));
const rows = cases.map(item => ({ ...item, ...JSON.parse(fs.readFileSync(path.join(dir, item.id + ".json"), "utf8")) }));
if (new Set(rows.map(row => row.runId)).size !== 1 || rows.some(row => !row.old || !row.new || (row.old.text && row.new.text && row.reviews.length !== 2)))
  throw new Error("Incomplete or mixed benchmark runs");
const dims = ["意图清晰", "上下文充分", "约束精确", "语义准确", "可操作性"];
const sum = values => values.reduce((a, b) => a + b, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const paired = rows.filter(row => row.reviews.length === 2);
const bothPass = paired.filter(row => row.old.valid && row.new.valid);
function scores(row, key) {
  return dims.map((_, i) => mean(row.reviews.map(review => review[review.flipped === (key === "new") ? "A" : "B"][i])));
}
function summarize(key) {
  const quality = dims.map((name, i) => [name, mean(paired.map(row => scores(row, key)[i]))]);
  const tokens = Object.fromEntries(["input", "output", "total"].map(metric => {
    const usage = rows.map(row => row[key].usage);
    const count = usage.map(value => value?.[metric + "_tokens"] ?? value?.[metric === "input" ? "prompt_tokens" : "completion_tokens"]);
    return [metric, count.every(Number.isFinite) ? mean(count) : null];
  }));
  return {
    passed: rows.filter(row => row[key].valid).length,
    dimensions: Object.fromEntries(quality),
    mean: mean(paired.map(row => mean(scores(row, key)))),
    meanBothPass: mean(bothPass.map(row => mean(scores(row, key)))),
    tokens
  };
}
const diff = row => sum(scores(row, "new")) - sum(scores(row, "old"));
const summary = { model: rows[0].model, cases: rows.length, paired: paired.length, bothPass: bothPass.length,
  old: summarize("old"), new: summarize("new"),
  wins: paired.filter(row => diff(row) > 0).length, ties: paired.filter(row => diff(row) === 0).length,
  losses: paired.filter(row => diff(row) < 0).length };
const details = rows.map(row => ({ ...row, scores: row.reviews.length ? { old: scores(row,"old"), new: scores(row,"new") } : null }));
fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({summary, details}, null, 2));
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
