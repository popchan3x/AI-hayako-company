import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicLearningWrite, migrateLearningStore, readLearningRows, withLearningStoreLock } from "../src/learningStore.js";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const learningDir = join(rootDir, "data", "learning");

try {
  await stat(join(rootDir, "logs", "daily-learning.lock"));
  throw new Error("Daily learning is active. Stop the site after learning completes before migrating.");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const result = await migrateLearningStore(learningDir);
const archived = await withLearningStoreLock(learningDir, async () => {
  const directory = join(learningDir, "backups", `legacy-${Date.now()}`);
  const names = [];
  for (const kind of ["signals", "outcomes"]) {
    const path = join(learningDir, `${kind}.jsonl`);
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const rows = text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    const hash = createHash("sha256");
    for (const line of rows.map((row) => JSON.stringify(row)).sort()) hash.update(`${line}\n`);
    const check = result.manifest.snapshot[kind];
    if (rows.length !== check.rows || hash.digest("hex") !== check.sha256) {
      throw new Error(`Legacy data changed; retained original ${kind} file for inspection.`);
    }
    await mkdir(directory, { recursive: true });
    await rename(path, join(directory, `${kind}.jsonl`));
    names.push(kind);
  }
  return { directory: names.length ? relative(rootDir, directory).replaceAll("\\", "/") : null, names };
});

const report = {
  ...result,
  archived,
  current: {
    signals: (await readLearningRows(learningDir, "signals")).length,
    outcomes: (await readLearningRows(learningDir, "outcomes")).length
  }
};
const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
await atomicLearningWrite(join(rootDir, "reports", `learning-storage-migration-${date}.json`), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
