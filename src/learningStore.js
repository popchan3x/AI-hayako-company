import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const kinds = new Set(["signals", "outcomes"]);
const defaultMaxFileBytes = 8 * 1024 * 1024;

function assertKind(kind) {
  if (!kinds.has(kind)) throw new Error(`Unknown learning record type: ${kind}`);
}

export async function atomicLearningWrite(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, "utf8");
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function readJsonl(path) {
  try {
    const text = await readFile(path, "utf8");
    return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function readLearningStoreManifest(learningDir) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(learningDir, "storage.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (manifest.version !== 1 || !/^partitions\/v1-[a-z0-9-]+$/.test(manifest.directory)
    || !Number.isSafeInteger(manifest.maxFileBytes) || manifest.maxFileBytes < 1) {
    throw new Error("Invalid learning storage manifest; refusing to guess its location.");
  }
  return manifest;
}

async function partitionNames(directory) {
  const names = await readdir(directory);
  return names.filter((name) => /^(?:\d{4}-\d{2}-\d{2}|undated)\.\d{6}\.jsonl$/.test(name)).sort();
}

export async function readLearningRows(learningDir, kind) {
  assertKind(kind);
  const manifest = await readLearningStoreManifest(learningDir);
  if (!manifest) return readJsonl(join(learningDir, `${kind}.jsonl`));
  const directory = join(learningDir, manifest.directory, kind);
  const rows = [];
  // A missing active directory/file is corruption, not an empty learning history.
  for (const name of await partitionNames(directory)) {
    const text = await readFile(join(directory, name), "utf8");
    rows.push(...text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line)));
  }
  return rows;
}

function rowDate(row) {
  return typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : "undated";
}

async function appendPartitionRows(learningDir, manifest, kind, rows) {
  const directory = join(learningDir, manifest.directory, kind);
  await mkdir(directory, { recursive: true });
  const byDate = new Map();
  for (const row of rows) {
    const date = rowDate(row);
    const lines = byDate.get(date) || [];
    const line = `${JSON.stringify(row)}\n`;
    if (Buffer.byteLength(line) > manifest.maxFileBytes) throw new Error("Learning record exceeds partition size limit.");
    lines.push(line);
    byDate.set(date, lines);
  }
  const names = await partitionNames(directory);
  for (const [date, lines] of byDate) {
    const latest = names.filter((name) => name.startsWith(`${date}.`)).at(-1);
    let part = latest ? Number(latest.split(".")[1]) : 1;
    let path = join(directory, `${date}.${String(part).padStart(6, "0")}.jsonl`);
    let bytes = latest ? (await stat(path)).size : 0;
    let buffer = "";
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line);
      if (bytes + lineBytes > manifest.maxFileBytes) {
        if (buffer) await appendFile(path, buffer, "utf8");
        buffer = "";
        part += 1;
        if (part > 999999) throw new Error("Too many learning partitions for one date.");
        path = join(directory, `${date}.${String(part).padStart(6, "0")}.jsonl`);
        bytes = 0;
      }
      buffer += line;
      bytes += lineBytes;
    }
    if (buffer) await appendFile(path, buffer, "utf8");
  }
}

// Lock every writer (including CLI runs) for the entire read/modify/write operation.
// Stale locks are never removed on age alone: a long-running writer may still own one.
export async function withLearningStoreLock(learningDir, action) {
  await mkdir(learningDir, { recursive: true });
  const lockPath = join(learningDir, ".writer.lock");
  try {
    await mkdir(lockPath);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("Learning data is in use. Wait for the current writer before retrying.");
    throw error;
  }
  try {
    await writeFile(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return await action();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}

export async function appendLearningRows(learningDir, kind, rows) {
  assertKind(kind);
  if (!rows.length) return;
  const manifest = await readLearningStoreManifest(learningDir);
  if (manifest) return appendPartitionRows(learningDir, manifest, kind, rows);
  await mkdir(learningDir, { recursive: true });
  await appendFile(join(learningDir, `${kind}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
}

function digest(rows) {
  const hash = createHash("sha256");
  for (const line of rows.map((row) => JSON.stringify(row)).sort()) hash.update(`${line}\n`);
  return hash.digest("hex");
}

async function publishSnapshot(learningDir, signals, outcomes, maxFileBytes) {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new Error("Invalid partition size limit.");
  const manifest = { version: 1, directory: `partitions/v1-${randomUUID()}`, maxFileBytes };
  const checks = {};
  for (const [kind, rows] of [["signals", signals], ["outcomes", outcomes]]) {
    await appendPartitionRows(learningDir, manifest, kind, rows);
    const directory = join(learningDir, manifest.directory, kind);
    const restored = [];
    for (const name of await partitionNames(directory)) restored.push(...await readJsonl(join(directory, name)));
    const before = digest(rows);
    const after = digest(restored);
    if (rows.length !== restored.length || before !== after) throw new Error(`Learning migration verification failed: ${kind}`);
    checks[kind] = { rows: rows.length, sha256: before };
  }
  manifest.verifiedAt = new Date().toISOString();
  manifest.snapshot = checks;
  // Switch readers only after both record types have been written and verified.
  await atomicLearningWrite(join(learningDir, "storage.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export async function replaceLearningRows(learningDir, kind, rows) {
  assertKind(kind);
  const manifest = await readLearningStoreManifest(learningDir);
  if (!manifest) {
    return atomicLearningWrite(join(learningDir, `${kind}.jsonl`), rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "");
  }
  const other = kind === "signals" ? "outcomes" : "signals";
  const otherRows = await readLearningRows(learningDir, other);
  return publishSnapshot(learningDir, kind === "signals" ? rows : otherRows, kind === "outcomes" ? rows : otherRows, manifest.maxFileBytes);
}

export async function migrateLearningStore(learningDir, { maxFileBytes = defaultMaxFileBytes } = {}) {
  return withLearningStoreLock(learningDir, async () => {
    const current = await readLearningStoreManifest(learningDir);
    if (current) return { migrated: false, manifest: current };
    const signals = await readLearningRows(learningDir, "signals");
    const outcomes = await readLearningRows(learningDir, "outcomes");
    const manifest = await publishSnapshot(learningDir, signals, outcomes, maxFileBytes);
    return { migrated: true, manifest };
  });
}
