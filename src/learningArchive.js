import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLearningRows, readLearningStoreManifest } from "./learningStore.js";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const learningDir = join(rootDir, "data", "learning");
const reportsDir = join(rootDir, "reports");
const reportPattern = /^(?:site-)?market-ai-daily-learning-(\d{4}-\d{2}-\d{2})(?:-\d{4})?\.md$/;

async function readJsonlStats(kind) {
  const rows = await readLearningRows(learningDir, kind);
  const unique = new Set(rows.map((row) => row.id).filter(Boolean)).size;
  return { rows: rows.length, unique, duplicates: rows.length - unique };
}

async function readManifest() {
  try {
    return JSON.parse(await readFile(join(learningDir, "codex-import.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function readLearningArchive() {
  const [manifest, signals, outcomes, names, storage] = await Promise.all([
    readManifest(),
    readJsonlStats("signals"),
    readJsonlStats("outcomes"),
    readdir(reportsDir),
    readLearningStoreManifest(learningDir)
  ]);
  const reports = names
    .map((name) => ({ name, match: name.match(reportPattern) }))
    .filter((item) => item.match)
    .map((item) => ({ date: item.match[1], path: `reports/${item.name}` }))
    .sort((a, b) => b.path.localeCompare(a.path));

  return {
    integrated: Boolean(manifest),
    importedAt: manifest?.importedAt || null,
    source: manifest?.source || null,
    dataPolicy: storage ? "日付別の正式な累積学習データを読み込み、旧形式はローカルの退避先に保管しています。" : manifest?.dataPolicy || null,
    signals,
    outcomes,
    storage: storage ? { version: storage.version, directory: storage.directory, maxFileBytes: storage.maxFileBytes } : { version: 0 },
    reports: {
      count: reports.length,
      firstDate: reports.at(-1)?.date || null,
      lastDate: reports[0]?.date || null,
      recent: reports.slice(0, 8)
    },
    automationMemoryImported: Boolean(manifest?.automationMemory)
  };
}
