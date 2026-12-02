import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildLearningSummary } from "../src/learning.js";
import { readLearningRows, replaceLearningRows, withLearningStoreLock } from "../src/learningStore.js";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const learningDir = join(rootDir, "data", "learning");
const summaryJsonPath = join(learningDir, "learning-summary.json");
const summaryMdPath = join(learningDir, "learning-summary.md");
const importManifestPath = join(learningDir, "codex-import.json");
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = join(learningDir, "backups", `before-consolidation-${timestamp}`);

function dedupeLatest(rows, dateField) {
  const byId = new Map();
  const order = [];
  for (const row of rows) {
    if (!byId.has(row.id)) order.push(row.id);
    const current = byId.get(row.id);
    const currentTime = Date.parse(current?.[dateField] || "") || 0;
    const candidateTime = Date.parse(row[dateField] || "") || 0;
    if (!current || candidateTime >= currentTime) byId.set(row.id, row);
  }
  return order.map((id) => byId.get(id));
}

const consolidation = await withLearningStoreLock(learningDir, async () => {
  await mkdir(backupDir, { recursive: true });
  for (const path of [summaryJsonPath, summaryMdPath, importManifestPath]) {
    await copyFile(path, join(backupDir, path.split(/[\\/]/).at(-1)));
  }

  const signalsBefore = await readLearningRows(learningDir, "signals");
  const outcomesBefore = await readLearningRows(learningDir, "outcomes");
  await writeFile(join(backupDir, "signals.jsonl"), `${signalsBefore.map((row) => JSON.stringify(row)).join("\n")}\n`);
  await writeFile(join(backupDir, "outcomes.jsonl"), `${outcomesBefore.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const signalsAfter = dedupeLatest(signalsBefore, "generatedAt");
  const outcomesAfter = dedupeLatest(outcomesBefore, "evaluatedAt");

  await replaceLearningRows(learningDir, "signals", signalsAfter);
  await replaceLearningRows(learningDir, "outcomes", outcomesAfter);

  const importManifest = JSON.parse(await readFile(importManifestPath, "utf8"));
  importManifest.consolidation = {
    completedAt: new Date().toISOString(),
    policy: "同じIDは最新のgeneratedAtまたはevaluatedAtを持つ1件に統合する。",
    backupDirectory: relative(rootDir, backupDir).replaceAll("\\", "/"),
    signals: {
      before: signalsBefore.length,
      after: signalsAfter.length,
      removedDuplicates: signalsBefore.length - signalsAfter.length
    },
    outcomes: {
      before: outcomesBefore.length,
      after: outcomesAfter.length,
      removedDuplicates: outcomesBefore.length - outcomesAfter.length
    }
  };
  importManifest.signals = { rows: signalsAfter.length, unique: signalsAfter.length, duplicates: 0 };
  importManifest.outcomes = { rows: outcomesAfter.length, unique: outcomesAfter.length, duplicates: 0 };
  await writeFile(importManifestPath, `${JSON.stringify(importManifest, null, 2)}\n`, "utf8");
  return importManifest.consolidation;
});

const summary = await rebuildLearningSummary({ provider: "combined" });

console.log(JSON.stringify({
  ok: true,
  backupDirectory: consolidation.backupDirectory,
  signals: consolidation.signals,
  outcomes: consolidation.outcomes,
  summaryTotals: summary.totals
}, null, 2));
