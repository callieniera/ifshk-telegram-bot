import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CacheDBUtils, DBUtils } from "../server/helpers/classes/storage.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const storageDbPath = resolve(__dirname, "../database/storage.db");

const createdTables: string[] = [];
let tableSeq = 0;

function nextTableName(prefix: string): string {
	const name = `test_${prefix}_${process.pid}_${Date.now()}_${++tableSeq}`;
	createdTables.push(name);
	return name;
}

after(() => {
	if (createdTables.length === 0) return;
	const db = new DatabaseSync(storageDbPath);
	try {
		for (const table of createdTables) {
			db.exec(`DROP TABLE IF EXISTS "${table}"`);
		}
	} finally {
		db.close();
	}
});

test("DBUtils persists data across instances and supports nested get/add/remove/reset", async () => {
	const table = nextTableName("persist");
	const db1 = new DBUtils(table);

	// Initial empty root
	assert.deepEqual(await db1.get(""), {});
	assert.equal(await db1.get("missing/key"), null);

	// Nested key creation
	const added = await db1.add("events/100/meta", { title: "IFS HK", active: true });
	assert.deepEqual(added, { title: "IFS HK", active: true });

	// Read from a fresh DBUtils instance pointing to the same SQLite table
	const db2 = new DBUtils(table);
	assert.deepEqual(await db2.get("events/100/meta"), { title: "IFS HK", active: true });
	assert.equal(await db2.get("events/100/meta/title"), "IFS HK");
	assert.equal(await db2.get("events/100/meta/title/deeper"), null);

	// Verify directly on disk via node:sqlite
	const rawDb = new DatabaseSync(storageDbPath);
	try {
		const row = rawDb.prepare(`SELECT value FROM "${table}" WHERE id = 1`).get() as { value?: string } | undefined;
		assert.ok(row?.value);
		const parsed = JSON.parse(row.value) as { events: Record<string, { meta: { title: string } }> };
		assert.equal(parsed.events["100"]?.meta.title, "IFS HK");
	} finally {
		rawDb.close();
	}

	// override=false merges plain objects without clobbering existing keys
	await db2.add("events/100/meta", { timezone: "UTC+8" }, false);
	assert.deepEqual(await db1.get("events/100/meta"), {
		title: "IFS HK",
		active: true,
		timezone: "UTC+8",
	});

	// override=false on existing scalar preserves existing value
	await db2.add("events/100/meta/title", "Should Not Overwrite", false);
	assert.equal(await db1.get("events/100/meta/title"), "IFS HK");

	// override=true (default) replaces existing value
	await db2.add("events/100/meta/title", "Updated IFS HK");
	assert.equal(await db1.get("events/100/meta/title"), "Updated IFS HK");

	// remove nested leaf key preserves siblings
	await db1.remove("events/100/meta/active");
	assert.deepEqual(await db2.get("events/100/meta"), {
		title: "Updated IFS HK",
		timezone: "UTC+8",
	});

	// remove non-existent path is a safe no-op
	await db1.remove("nonexistent/a/b/c");
	assert.equal(await db2.get("events/100/meta/title"), "Updated IFS HK");

	// root-level merge (override=false) and replace (override=true)
	await db1.add("", { extraRoot: 42 }, false);
	assert.equal(await db2.get("extraRoot"), 42);
	assert.equal(await db2.get("events/100/meta/title"), "Updated IFS HK");

	await db1.add("", { replaced: true });
	assert.deepEqual(await db2.get(""), { replaced: true });

	// remove("") clears root
	await db1.remove("");
	assert.deepEqual(await db2.get(""), {});

	// reset() flushes root back to {}
	await db1.add("k", "v");
	assert.equal(await db2.get("k"), "v");
	await db1.reset();
	assert.deepEqual(await db2.get(""), {});
});

test("DBUtils handles concurrent async writes across shared instances without lost writes or SQLite lock errors", async () => {
	const table = nextTableName("concurrency");
	const dbA = new DBUtils(table);
	const dbB = new DBUtils(table);

	const totalWrites = 60;
	const writePromises: Array<Promise<unknown>> = [];
	for (let i = 0; i < totalWrites; i++) {
		const client = i % 2 === 0 ? dbA : dbB;
		writePromises.push(client.add(`items/item_${i}`, { index: i, writer: i % 2 === 0 ? "A" : "B" }));
	}
	const results = await Promise.all(writePromises);
	for (const res of results) {
		assert.notEqual(res, false, "Concurrent DBUtils.add must not fail with SQLite lock/transaction error");
	}

	const allItems = await dbA.get<Record<string, { index: number; writer: string }>>("items");
	assert.ok(allItems, "Expected items object to exist");
	assert.equal(Object.keys(allItems).length, totalWrites, "Every concurrent write must be preserved with zero lost updates");
	for (let i = 0; i < totalWrites; i++) {
		assert.deepEqual(allItems[`item_${i}`], { index: i, writer: i % 2 === 0 ? "A" : "B" });
	}

	// Concurrent mixed removes and reads
	const ops: Array<Promise<unknown>> = [];
	for (let i = 0; i < 20; i++) {
		ops.push(dbA.remove(`items/item_${i}`));
		ops.push(dbB.get(`items/item_${i + 20}`));
	}
	await Promise.all(ops);

	const remaining = await dbB.get<Record<string, unknown>>("items");
	assert.ok(remaining);
	assert.equal(Object.keys(remaining).length, totalWrites - 20);
	for (let i = 0; i < 20; i++) {
		assert.equal(remaining[`item_${i}`], undefined);
	}
	for (let i = 20; i < totalWrites; i++) {
		assert.ok(remaining[`item_${i}`], `Expected item_${i} to remain`);
	}
});

test("CacheDBUtils isolates keys per ID and supports has/add/get/remove/getAll", () => {
	const cache = new CacheDBUtils<string>();
	assert.equal(cache.has(1, "k"), undefined);
	assert.equal(cache.get(1, "k"), undefined);
	assert.equal(cache.remove(1, "k"), undefined);
	assert.equal(cache.getAll(1), undefined);

	assert.equal(cache.add(1, "a", "alpha"), true);
	assert.equal(cache.add(1, "b", "beta"), true);
	assert.equal(cache.add("2", "a", "other"), true);

	assert.equal(cache.has(1, "a"), true);
	assert.equal(cache.has(1, "missing"), false);
	assert.equal(cache.get(1, "a"), "alpha");
	assert.equal(cache.get("2", "a"), "other");
	assert.equal(cache.getAll(1)?.size, 2);

	assert.equal(cache.remove(1, "a"), true);
	assert.equal(cache.has(1, "a"), false);
	assert.equal(cache.getAll(1)?.size, 1);
});

test("storage module handles concurrent multi-process initialization without SQLite lock errors", async () => {
	const table = nextTableName("multiproc_init");
	const storageModuleUrl = pathToFileURL(resolve(__dirname, "../server/helpers/classes/storage.ts")).href;
	const workerScript = `
		import { DBUtils } from ${JSON.stringify(storageModuleUrl)};
		const db = new DBUtils(${JSON.stringify(table)});
		const val = await db.get("");
		if (val === null) {
			throw new Error("Expected initialized root object");
		}
	`;

	const workerCount = 8;
	const results = await Promise.all(
		Array.from({ length: workerCount }, () =>
			new Promise<{ code: number | null; stderr: string }>((resolveWorker) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
					stdio: ["ignore", "ignore", "pipe"],
				});
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.on("close", (code) => {
					resolveWorker({ code, stderr });
				});
			})
		)
	);

	for (const [idx, result] of results.entries()) {
		assert.equal(result.code, 0, `Worker ${idx} failed (exit ${result.code}): ${result.stderr}`);
	}
});
