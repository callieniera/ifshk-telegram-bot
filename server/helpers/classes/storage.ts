import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const _dbDir = resolve(__dirname, "../../../database");
if (!existsSync(_dbDir)) mkdirSync(_dbDir, { recursive: true });

type JsonRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSqliteBusyError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const errcode = "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : undefined;
	if (errcode === 5 || errcode === 6) return true;
	const message = "message" in error && typeof error.message === "string" ? error.message.toLowerCase() : "";
	return message.includes("database is locked") || message.includes("sqlite_busy");
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runWithBusyRetry<T>(operation: () => T, maxAttempts = 20, baseDelayMs = 25): T {
	for (let attempt = 1; ; attempt++) {
		try {
			return operation();
		} catch (error: unknown) {
			if (!isSqliteBusyError(error) || attempt >= maxAttempts) {
				throw error;
			}
			const jitter = Math.floor(Math.random() * 25);
			const delay = Math.min(250, baseDelayMs * attempt) + jitter;
			sleepSync(delay);
		}
	}
}

function ensureWalMode(db: DatabaseSync): void {
	runWithBusyRetry(() => {
		const row = db.prepare("PRAGMA journal_mode").get();
		if (isPlainObject(row) && typeof row.journal_mode === "string" && row.journal_mode.toLowerCase() === "wal") {
			return;
		}
		db.exec("PRAGMA journal_mode = WAL");
	});
}

const _sharedDB = new DatabaseSync(join(_dbDir, "storage.db"), { timeout: 5000 });
_sharedDB.exec("PRAGMA busy_timeout = 5000");
ensureWalMode(_sharedDB);

class DBUtils {
	readonly #stmtRead: StatementSync;
	readonly #stmtWrite: StatementSync;

	constructor(target: string, _ignored?: unknown) {
		runWithBusyRetry(() => {
			_sharedDB.exec(`CREATE TABLE IF NOT EXISTS "${target}" (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL DEFAULT '{}')`);
			_sharedDB.exec(`INSERT OR IGNORE INTO "${target}" (id, value) VALUES (1, '{}')`);
		});
		this.#stmtRead = _sharedDB.prepare(`SELECT value FROM "${target}" WHERE id = 1`);
		this.#stmtWrite = _sharedDB.prepare(`UPDATE "${target}" SET value = ? WHERE id = 1`);
	}

	#readRoot(): JsonRecord {
		const row = this.#stmtRead.get();
		if (isPlainObject(row) && typeof row.value === "string") {
			const parsed: unknown = JSON.parse(row.value);
			return isPlainObject(parsed) ? parsed : {};
		}
		return {};
	}

	#writeRoot(obj: unknown): void {
		this.#stmtWrite.run(JSON.stringify(obj));
	}

	#resolvePath(key: string): string[] {
		return key.split("/").filter(Boolean);
	}

	async get<T = unknown>(key: string): Promise<T | null> {
		return await new Promise((resolvePromise) => {
			try {
				const root = this.#readRoot();
				const segments = this.#resolvePath(key);
				if (!segments.length) return resolvePromise(root as T);
				let node: unknown = root;
				for (const seg of segments) {
					if (!isPlainObject(node)) return resolvePromise(null);
					node = node[seg];
				}
				return resolvePromise(node === undefined ? null : (node as T));
			} catch (e) {
				console.error(e);
				return resolvePromise(null);
			}
		});
	}

	async add<T = unknown>(key: string, value: T, override?: boolean): Promise<T | false> {
		return await new Promise((resolvePromise) => {
			try {
				let result: unknown;
				_sharedDB.exec("BEGIN");
				try {
					const root = this.#readRoot();
					const segments = this.#resolvePath(key);
					if (!segments.length) {
						const nextRoot = override !== false ? value : Object.assign({}, root, value);
						this.#writeRoot(nextRoot);
						result = nextRoot;
					} else {
						let node: JsonRecord = root;
						for (let i = 0; i < segments.length - 1; i++) {
							const seg = segments[i];
							if (seg === undefined) continue;
							const next = node[seg];
							if (!isPlainObject(next)) {
								const created: JsonRecord = {};
								node[seg] = created;
								node = created;
							} else {
								node = next;
							}
						}
						const last = segments.at(-1);
						if (last !== undefined) {
							if (override !== false) {
								node[last] = value;
							} else if (node[last] === undefined) {
								node[last] = value;
							} else if (isPlainObject(node[last]) && isPlainObject(value)) {
								node[last] = Object.assign({}, node[last], value);
							}
							this.#writeRoot(root);
							result = node[last];
						}
					}
					_sharedDB.exec("COMMIT");
				} catch (txErr) {
					_sharedDB.exec("ROLLBACK");
					throw txErr;
				}
				return resolvePromise(result as T);
			} catch (e) {
				console.error(e);
				resolvePromise(false);
			}
		});
	}

	async remove(key: string): Promise<void> {
		return await new Promise((resolvePromise) => {
			try {
				_sharedDB.exec("BEGIN");
				try {
					const root = this.#readRoot();
					const segments = this.#resolvePath(key);
					if (!segments.length) {
						this.#writeRoot({});
					} else {
						let node: JsonRecord = root;
						let abort = false;
						for (let i = 0; i < segments.length - 1; i++) {
							const seg = segments[i];
							if (seg === undefined) continue;
							const next = node[seg];
							if (!isPlainObject(next)) {
								abort = true;
								break;
							}
							node = next;
						}
						const last = segments.at(-1);
						if (!abort && last !== undefined) {
							delete node[last];
							this.#writeRoot(root);
						}
					}
					_sharedDB.exec("COMMIT");
				} catch (txErr) {
					_sharedDB.exec("ROLLBACK");
					throw txErr;
				}
			} catch {
				// Preserve legacy silent error swallowing on remove
			}
			return resolvePromise();
		});
	}

	async reset(): Promise<void> {
		return await new Promise((resolvePromise) => {
			try {
				this.#writeRoot({});
			} catch {
				// Preserve legacy silent error swallowing on reset
			}
			return resolvePromise();
		});
	}
}

class CacheDBUtils<T = unknown> {
	readonly #db = new Map<string | number, Map<string, T>>();

	has(id: string | number, key: string): boolean | undefined {
		const storage = this.#db.get(id);
		if (!storage) return undefined;
		return storage.has(key);
	}

	add(id: string | number, key: string, value: T): true {
		let storage = this.#db.get(id);
		if (!storage) {
			storage = new Map<string, T>();
			this.#db.set(id, storage);
		}
		storage.set(key, value);
		return true;
	}

	get(id: string | number, key: string): T | undefined {
		const storage = this.#db.get(id);
		if (!storage) return undefined;
		return storage.get(key);
	}

	remove(id: string | number, key: string): true | undefined {
		const storage = this.#db.get(id);
		if (!storage) return undefined;
		storage.delete(key);
		return true;
	}

	getAll(id: string | number): Map<string, T> | undefined {
		return this.#db.get(id);
	}
}

export { DBUtils, CacheDBUtils };
