import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDailyLearning, rebuildLearningSummary } from "../src/learning.js";
import {
  appendLearningRows, migrateLearningStore, readLearningRows,
  readLearningStoreManifest, withLearningStoreLock
} from "../src/learningStore.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "market-ai-partitions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("legacy data remains readable and migration preserves complete row contents", async (t) => {
  const directory = await fixture(t);
  const signals = [{ id: "a", date: "2026-11-30", detail: "記録" }, { id: "b", date: "2026-12-01" }];
  const outcomes = [{ id: "a|4", date: "2026-12-01", netReturn: -0.1 }];
  await appendLearningRows(directory, "signals", signals);
  await appendLearningRows(directory, "outcomes", outcomes);
  assert.deepEqual(await readLearningRows(directory, "signals"), signals);
  const result = await migrateLearningStore(directory);
  assert.equal(result.migrated, true);
  assert.equal(result.manifest.snapshot.signals.rows, 2);
  assert.deepEqual(await readLearningRows(directory, "signals"), signals);
  assert.deepEqual(await readLearningRows(directory, "outcomes"), outcomes);
  assert.equal((await stat(join(directory, "signals.jsonl"))).isFile(), true);
});

test("partitions roll over by byte size, including Japanese text and later appends", async (t) => {
  const directory = await fixture(t);
  await migrateLearningStore(directory, { maxFileBytes: 180 });
  const rows = Array.from({ length: 15 }, (_, index) => ({ id: `${index}`, date: "2026-12-02", detail: "日本語の記録" }));
  await withLearningStoreLock(directory, () => appendLearningRows(directory, "signals", rows.slice(0, 7)));
  await withLearningStoreLock(directory, () => appendLearningRows(directory, "signals", rows.slice(7)));
  assert.deepEqual(await readLearningRows(directory, "signals"), rows);
  const manifest = await readLearningStoreManifest(directory);
  const path = join(directory, manifest.directory, "signals");
  const names = await readdir(path);
  assert.ok(names.length > 1);
  for (const name of names) assert.ok((await stat(join(path, name))).size <= 180);
});

test("manifest is the only active source and repeat migration does not double records", async (t) => {
  const directory = await fixture(t);
  const row = { id: "a", date: "2026-12-02" };
  await appendLearningRows(directory, "signals", [row]);
  const first = await migrateLearningStore(directory);
  await appendFile(join(directory, "signals.jsonl"), `${JSON.stringify(row)}\n`);
  const second = await migrateLearningStore(directory);
  assert.equal(second.migrated, false);
  assert.equal(first.manifest.directory, second.manifest.directory);
  assert.deepEqual(await readLearningRows(directory, "signals"), [row]);
});

test("failed migration does not publish a manifest or lose legacy records", async (t) => {
  const directory = await fixture(t);
  const row = { id: "large", date: "2026-12-02", detail: "a".repeat(300) };
  await appendLearningRows(directory, "signals", [row]);
  await assert.rejects(migrateLearningStore(directory, { maxFileBytes: 100 }), /size limit/);
  assert.equal(await readLearningStoreManifest(directory), null);
  assert.deepEqual(await readLearningRows(directory, "signals"), [row]);
});

test("malformed legacy JSON aborts migration instead of silently dropping a row", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "signals.jsonl"), '{"id":"a"}\n{invalid}\n');
  await assert.rejects(migrateLearningStore(directory), SyntaxError);
  assert.equal(await readLearningStoreManifest(directory), null);
  assert.match(await readFile(join(directory, "signals.jsonl"), "utf8"), /invalid/);
});

test("writer lock blocks a second writer and migration, then releases after errors", async (t) => {
  const directory = await fixture(t);
  await withLearningStoreLock(directory, async () => {
    await assert.rejects(migrateLearningStore(directory), /in use/);
    await assert.rejects(withLearningStoreLock(directory, () => {}), /in use/);
  });
  await assert.rejects(withLearningStoreLock(directory, () => { throw new Error("test failure"); }), /test failure/);
  assert.equal((await migrateLearningStore(directory)).migrated, true);
});

test("invalid dates cannot escape the storage folder", async (t) => {
  const directory = await fixture(t);
  await migrateLearningStore(directory);
  const rows = [{ id: "a", date: "../../outside" }, { id: "b" }];
  await withLearningStoreLock(directory, () => appendLearningRows(directory, "signals", rows));
  const manifest = await readLearningStoreManifest(directory);
  assert.deepEqual(await readdir(join(directory, manifest.directory, "signals")), ["undated.000001.jsonl"]);
  assert.deepEqual(await readLearningRows(directory, "signals"), rows);
});

test("invalid manifests and missing active directories fail instead of returning empty history", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "storage.json"), JSON.stringify({ version: 1, directory: "../outside", maxFileBytes: 100 }));
  await assert.rejects(readLearningRows(directory, "signals"), /Invalid learning storage/);
  await writeFile(join(directory, "storage.json"), JSON.stringify({ version: 1, directory: "partitions/v1-missing", maxFileBytes: 100 }));
  await assert.rejects(readLearningRows(directory, "signals"), { code: "ENOENT" });
});

test("daily learning and rebuild preserve counts and remove duplicates after migration", async (t) => {
  const directory = await fixture(t);
  const options = { provider: "demo", intervals: ["1d"], learningDir: directory, date: "2026-12-02", stage: "signals" };
  const first = await runDailyLearning(options);
  const rows = await readLearningRows(directory, "signals");
  await migrateLearningStore(directory);
  await withLearningStoreLock(directory, () => appendLearningRows(directory, "signals", [rows[0]]));
  const second = await runDailyLearning(options);
  assert.equal(second.totals.signals, first.totals.signals);
  assert.equal(second.totals.newSignals, 0);
  assert.equal(second.totals.duplicateSignals, 0);
  assert.equal((await readLearningRows(directory, "signals")).length, rows.length);
  const rebuilt = await rebuildLearningSummary({ learningDir: directory });
  assert.equal(rebuilt.totals.signals, rows.length);
  const outcomes = await runDailyLearning({ ...options, stage: "outcomes" });
  const repeated = await runDailyLearning({ ...options, stage: "outcomes" });
  assert.equal(repeated.totals.outcomes, outcomes.totals.outcomes);
  assert.equal(repeated.totals.newOutcomes, 0);
});
