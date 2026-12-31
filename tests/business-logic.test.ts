import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import EventHandlers, { parseStatBlock } from "../server/events/handle.ts";
import EventApp from "../server/events/index.ts";
import I18n from "../server/i18n/index.ts";
import type {
	AppInstances,
	EventDetails,
	TelegramApiResult,
	TelegramMessageResult,
	TelegramMethodsLike,
	UserInfo,
} from "../server/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const storageDbPath = resolve(__dirname, "../database/storage.db");

const originalFetch = globalThis.fetch;

interface MockSheetState {
	rows: string[][];
	subStatHeader: string;
	spreadsheetName: string;
	statusOverride?: number;
}

function makeFreshTimestamp(offsetMinutes = 0): { date: string; time: string } {
	// Event timezone is UTC+8
	const utcPlus8Ms = Date.now() + 8 * 60 * 60 * 1000 + offsetMinutes * 60 * 1000;
	const d = new Date(utcPlus8Ms);
	const pad = (n: number): string => String(n).padStart(2, "0");
	const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
	const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
	return { date, time };
}

function makeStatBlock(opts: {
	timeSpan?: string;
	agentName?: string;
	agentFaction?: string;
	date?: string;
	time?: string;
	level?: number | string;
	lifetimeAP?: number | string;
	distanceWalked?: number | string;
	extraHeaders?: string[];
	extraValues?: Array<string | number>;
}): string {
	const fresh = makeFreshTimestamp();
	const headers = [
		"Time Span",
		"Agent Name",
		"Agent Faction",
		"Date (yyyy-mm-dd)",
		"Time (hh:mm:ss)",
		"Level",
		"Lifetime AP",
		"Distance Walked",
		...(opts.extraHeaders ?? []),
	];
	const values = [
		opts.timeSpan ?? "ALL TIME",
		opts.agentName ?? "AgentAlpha",
		opts.agentFaction ?? "Enlightened",
		opts.date ?? fresh.date,
		opts.time ?? fresh.time,
		opts.level ?? 16,
		opts.lifetimeAP ?? 40000000,
		opts.distanceWalked ?? 500,
		...(opts.extraValues ?? []),
	];
	return `${headers.join("\t")}\n${values.join("\t")}`;
}

function makeEventDetails(overrides: Partial<EventDetails> = {}): EventDetails {
	const now = Date.now();
	return {
		eventDateTime: new Date(now),
		title: "IFS Hong Kong Test",
		timezone: "UTC+8",
		passcodeStartTime: new Date(now - 30 * 60 * 1000),
		mediaEndTime: new Date(now + 60 * 60 * 1000),
		restockTime: new Date(now + 60 * 60 * 1000),
		restockEndTime: new Date(now + 120 * 60 * 1000),
		passcodeEndTime: new Date(now + 120 * 60 * 1000),
		leaderEnl: { name: "EnlLead", username: "enllead", id: null },
		leaderRes: { name: "ResLead", username: "reslead", id: null },
		baseIntel: null,
		baseGoogle: null,
		restockIntel: null,
		restockGoogle: null,
		channel: null,
		...overrides,
	};
}

function installSheetsFetchStub(state: MockSheetState): () => void {
	const headerRow = [
		"Participated",
		"Flag",
		"UserID",
		"Blank",
		"Agent Name",
		"Faction",
		"Start Level",
		"End Level",
		"Level Diff",
		"Start AP",
		"End AP",
		"AP Diff",
		"Start SubStat",
		"End SubStat",
		state.subStatHeader,
	];
	if (state.rows.length === 0) {
		state.rows.push(headerRow);
	}

	const colLetterToIndex = (col: string): number => {
		let idx = 0;
		for (let i = 0; i < col.length; i++) {
			idx = idx * 26 + (col.charCodeAt(i) - 64);
		}
		return idx - 1;
	};

	const parseRange = (range: string): { startCol: number; endCol: number; startRow: number; endRow: number | null } => {
		const cleaned = range.replace(/^'[^']*'!/, "");
		const parts = cleaned.split(":");
		const parseRef = (ref: string): { col: number | null; row: number | null } => {
			const m = ref.match(/^([A-Z]*)(\d*)$/);
			return {
				col: m?.[1] ? colLetterToIndex(m[1]) : null,
				row: m?.[2] ? Number(m[2]) - 1 : null,
			};
		};
		const start = parseRef(parts[0] ?? "");
		const end = parts[1] ? parseRef(parts[1]) : start;
		return {
			startCol: start.col ?? 0,
			endCol: end.col ?? 25,
			startRow: start.row ?? 0,
			endRow: end.row,
		};
	};

	const stubFetch: typeof fetch = async (input, init) => {
		const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = (init?.method ?? "GET").toUpperCase();

		if (state.statusOverride && state.statusOverride >= 400) {
			return new Response(
				JSON.stringify({ error: { code: state.statusOverride, message: `Simulated ${state.statusOverride}` } }),
				{ status: state.statusOverride, headers: { "Content-Type": "application/json" } }
			);
		}

		// Metadata lookup (resolveTab)
		if (method === "GET" && urlStr.includes("fields=properties.title,sheets.properties")) {
			return new Response(
				JSON.stringify({
					properties: { title: state.spreadsheetName },
					sheets: [{ properties: { sheetId: 0, title: "Data", index: 0 } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } }
			);
		}

		const valuesMatch = urlStr.match(/\/values\/([^?]+)/);
		const range = valuesMatch?.[1] ? decodeURIComponent(valuesMatch[1]) : "";
		const parsed = parseRange(range);

		if (method === "GET") {
			const lastRow = parsed.endRow !== null ? parsed.endRow : state.rows.length - 1;
			const out: string[][] = [];
			for (let r = parsed.startRow; r <= lastRow && r < state.rows.length; r++) {
				const row = state.rows[r] ?? [];
				const slice: string[] = [];
				for (let c = parsed.startCol; c <= parsed.endCol && c < row.length; c++) {
					slice.push(row[c] ?? "");
				}
				out.push(slice);
			}
			return new Response(JSON.stringify({ range, values: out }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}

		if (method === "PUT") {
			const bodyText = typeof init?.body === "string" ? init.body : "{}";
			const body = JSON.parse(bodyText) as { values?: unknown[][] };
			const incoming = body.values ?? [];
			for (let rOffset = 0; rOffset < incoming.length; rOffset++) {
				const targetRowIdx = parsed.startRow + rOffset;
				while (state.rows.length <= targetRowIdx) state.rows.push([]);
				const targetRow = state.rows[targetRowIdx];
				if (!targetRow) continue;
				const incomingRow = incoming[rOffset] ?? [];
				for (let cOffset = 0; cOffset < incomingRow.length; cOffset++) {
					const val = incomingRow[cOffset];
					const cIdx = parsed.startCol + cOffset;
					if (val === undefined || val === null) {
						targetRow[cIdx] = "";
					} else if (typeof val === "boolean") {
						targetRow[cIdx] = val ? "TRUE" : "FALSE";
					} else {
						targetRow[cIdx] = String(val);
					}
				}
			}
			return new Response(JSON.stringify({ updatedRange: range }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}

		return new Response(JSON.stringify({ error: { message: "Unexpected fetch" } }), { status: 404 });
	};

	globalThis.fetch = stubFetch;
	return () => {
		globalThis.fetch = originalFetch;
	};
}

interface RecordedTelegramCall {
	method: string;
	args: unknown[];
}

function createTestInstances(): {
	instances: AppInstances;
	tgCalls: RecordedTelegramCall[];
	scheduleSaveCalls: { count: number };
} {
	const tgCalls: RecordedTelegramCall[] = [];
	const scheduleSaveCalls = { count: 0 };
	let nextMsgId = 100;

	const methods: TelegramMethodsLike = {
		async sendMessage(chat_id, text, additionalOptions): Promise<TelegramApiResult<TelegramMessageResult>> {
			tgCalls.push({ method: "sendMessage", args: [chat_id, text, additionalOptions] });
			return { ok: true, result: { message_id: ++nextMsgId } };
		},
		async sendChatAction(chat_id, action, additionalOptions): Promise<TelegramApiResult> {
			tgCalls.push({ method: "sendChatAction", args: [chat_id, action, additionalOptions] });
			return { ok: true };
		},
		async sendPhotoFile(chat_id, _fileBuffer, filename, additionalOptions): Promise<TelegramApiResult<TelegramMessageResult>> {
			tgCalls.push({ method: "sendPhotoFile", args: [chat_id, filename, additionalOptions] });
			return { ok: true, result: { message_id: ++nextMsgId } };
		},
		async editMessageText(chat_id, message_id, text, additionalOptions): Promise<TelegramApiResult<TelegramMessageResult>> {
			tgCalls.push({ method: "editMessageText", args: [chat_id, message_id, text, additionalOptions] });
			return { ok: true, result: { message_id } };
		},
		async deleteMessage(chat_id, message_id): Promise<TelegramApiResult> {
			tgCalls.push({ method: "deleteMessage", args: [chat_id, message_id] });
			return { ok: true };
		},
		async deleteMessages(chat_id, message_ids): Promise<TelegramApiResult> {
			tgCalls.push({ method: "deleteMessages", args: [chat_id, message_ids] });
			return { ok: true };
		},
	};

	const server = Fastify({ logger: false });
	const instances: AppInstances = {
		server,
		onclose: [],
		google: {
			async getServiceAccountToken() {
				return "fake-google-token";
			},
			clearCachedToken() {},
		},
		i18n: new I18n(),
		telegram: {
			BOT_USERNAME: "TestIFSBot",
			BOT_USERID: 999,
			methods,
		},
		events: {
			initSync: async () => true,
			createNewEvent: () => {
				throw new Error("not used");
			},
			noteLeaderSight: () => {},
			getLeaderEvents: () => [],
			getCurrentEvent: () => [],
			getEvent: () => null,
			destroyEvent: () => {},
			scheduleSave: () => {
				scheduleSaveCalls.count++;
			},
		},
	};

	return { instances, tgCalls, scheduleSaveCalls };
}

beforeEach(() => {
	globalThis.fetch = originalFetch;
});

after(() => {
	globalThis.fetch = originalFetch;
});

test("parseStatBlock handles tab-separated edge cases, extra columns, malformed numbers, and space-separated fallback", () => {
	// Standard tab-separated with Resistance faction and custom extra column
	const knownKeys = ["Time Span", "Agent Name", "Agent Faction", "Date (yyyy-mm-dd)", "Time (hh:mm:ss)", "Level", "Lifetime AP", "Distance Walked"];
	const valid = [
		"Time Span\tAgent Name\tAgent Faction\tDate (yyyy-mm-dd)\tTime (hh:mm:ss)\tLevel\tLifetime AP\tDistance Walked\tCustom Stat",
		"ALL TIME\tBlueAgent\tResistance\t2026-12-17\t15:00:00\t12\t12345678\t456\t789",
	].join("\n");
	const res1 = parseStatBlock(valid, knownKeys);
	assert.equal(res1.ok, true);
	if (res1.ok) {
		assert.equal(res1.values.TimeSpan, "ALLTIME");
		assert.equal(res1.values.AgentName, "BlueAgent");
		assert.equal(res1.values.AgentFaction, "Resistance");
		assert.equal(res1.values.Level, 12);
		assert.equal(res1.values.LifetimeAP, 12345678);
		assert.equal(res1.values.DistanceWalked, 456);
		assert.equal(res1.values.CustomStat, 789);
	}
	assert.equal(knownKeys.includes("Custom Stat"), false, "Unknown header must not mutate knownKeys");

	// Malformed numeric values (e.g. comma-formatted or alphabetic) stay normalized strings rather than NaN
	const malformedNum = [
		"Time Span\tAgent Name\tAgent Faction\tLevel\tLifetime AP",
		"ALL TIME\tAlpha Agent\tEnlightened\tXVI\t40,000,000",
	].join("\n");
	const resMalformed = parseStatBlock(malformedNum);
	assert.equal(resMalformed.ok, true);
	if (resMalformed.ok) {
		assert.equal(resMalformed.values.AgentName, "AlphaAgent");
		assert.equal(resMalformed.values.Level, "XVI");
		assert.equal(resMalformed.values.LifetimeAP, "40,000,000");
	}

	// Missing column in values row -> Invalid
	const missingCol = [
		"Time Span\tAgent Name\tAgent Faction\tLevel",
		"ALL TIME\tAgentX\tEnlightened",
	].join("\n");
	assert.deepEqual(parseStatBlock(missingCol), { ok: false, error: "Invalid" });

	// Extra column in values row -> Invalid
	const extraCol = [
		"Time Span\tAgent Name",
		"ALL TIME\tAgentX\tExtraVal",
	].join("\n");
	assert.deepEqual(parseStatBlock(extraCol), { ok: false, error: "Invalid" });

	// Trailing empty tab cells are filtered out symmetrically
	const trailingTabs = [
		"Time Span\tAgent Name\t\t",
		"ALL TIME\tAgentX\t",
	].join("\n");
	const resTrailing = parseStatBlock(trailingTabs);
	assert.equal(resTrailing.ok, true);
	if (resTrailing.ok) {
		assert.equal(resTrailing.values.AgentName, "AgentX");
	}

	// Space-separated fallback stops at DistanceWalked
	const spaceInput = [
		"Time Span Agent Name Agent Faction Date (yyyy-mm-dd) Time (hh:mm:ss) Level Lifetime AP Distance Walked Extra",
		"ALL TIME SpaceAgent Enlightened 2026-12-17 15:00:00 15 25000000 321 999",
	].join("\n");
	const resSpace = parseStatBlock(spaceInput);
	assert.equal(resSpace.ok, true);
	if (resSpace.ok) {
		assert.equal(resSpace.values.AgentName, "SpaceAgent");
		assert.equal(resSpace.values.AgentFaction, "Enlightened");
		assert.equal(resSpace.values.Level, 15);
		assert.equal(resSpace.values.LifetimeAP, 25000000);
		assert.equal(resSpace.values.DistanceWalked, 321);
		assert.equal(resSpace.values.Extra, undefined);
	}

	// Space-separated single line -> Invalid
	assert.deepEqual(parseStatBlock("Time Span Agent Name"), { ok: false, error: "Invalid" });

	// Wrong Time Span (WEEK / MONTH) -> Wrong_Value_Type
	const weekSpan = "Time Span\tAgent Name\nWEEK\tAgentX";
	assert.deepEqual(parseStatBlock(weekSpan), { ok: false, error: "Wrong_Value_Type" });
});

test("EventHandlers submit lifecycle: 1st-stat check-in, 2nd-stat AP thresholds, recursion, stale/missing fields, and account mismatch", async (t) => {
	const sheetState: MockSheetState = {
		rows: [],
		subStatHeader: "Distance Walked",
		spreadsheetName: "IFS Sheet",
	};
	const restoreFetch = installSheetsFetchStub(sheetState);
	const { instances } = createTestInstances();
	t.after(async () => {
		restoreFetch();
		await instances.server.close();
	});

	const evt = new EventHandlers(instances, {
		eventID: 42,
		sheetID: "sheet-42",
		details: makeEventDetails(),
	});
	await evt.initSync();

	const user1: UserInfo = { id: 10001, username: "alpha", language_code: "en" };
	const user2: UserInfo = { id: 10002, username: "beta", language_code: "en" };

	// Missing required field (no Distance Walked)
	const missingFieldStat = [
		"Time Span\tAgent Name\tAgent Faction\tDate (yyyy-mm-dd)\tTime (hh:mm:ss)\tLevel\tLifetime AP",
		`ALL TIME\tAgentAlpha\tEnlightened\t${makeFreshTimestamp().date}\t${makeFreshTimestamp().time}\t16\t40000000`,
	].join("\n");
	const missingRes = await evt.submit(missingFieldStat, user1);
	assert.equal(typeof missingRes, "string");
	assert.ok(String(missingRes).includes("DistanceWalked"));

	// Stale stat (15 minutes old)
	const staleTs = makeFreshTimestamp(-15);
	const staleRes = await evt.submit(makeStatBlock({ date: staleTs.date, time: staleTs.time }), user1);
	assert.equal(staleRes, instances.i18n.t(user1, "error.stat_stale"));

	// 1st-stat submission succeeds
	const firstRes = await evt.submit(
		makeStatBlock({ agentName: "AgentAlpha", agentFaction: "Enlightened", level: 15, lifetimeAP: 30000000, distanceWalked: 100 }),
		user1
	);
	assert.deepEqual(firstRes, { agentName: "AgentAlpha", agentFaction: "Enlightened" });
	assert.equal(evt.getLanguageCode(user1.id), "en");

	// Mismatched account: same Telegram user submitting a different agent name
	const wrongAgentRes = await evt.submit(
		makeStatBlock({ agentName: "DifferentAgent", agentFaction: "Enlightened", level: 10, lifetimeAP: 5000000, distanceWalked: 50 }),
		user1
	);
	assert.equal(wrongAgentRes, instances.i18n.t(user1, "error.account_not_match"));

	// Mismatched account: different Telegram user submitting AgentAlpha's stats
	const hijackRes = await evt.submit(
		makeStatBlock({ agentName: "AgentAlpha", agentFaction: "Enlightened", level: 15, lifetimeAP: 30020000, distanceWalked: 105 }),
		user2
	);
	assert.equal(hijackRes, instances.i18n.t(user2, "error.account_not_match"));

	// 2nd-stat with AP <= startAP fails
	const lowerApRes = await evt.submit(
		makeStatBlock({ agentName: "AgentAlpha", agentFaction: "Enlightened", level: 15, lifetimeAP: 30000000, distanceWalked: 102 }),
		user1
	);
	assert.equal(lowerApRes, instances.i18n.t(user1, "error.lifetime_ap"));

	// 2nd-stat with AP gain < 10000 (below qualification threshold)
	const belowThresholdRes = await evt.submit(
		makeStatBlock({ agentName: "AgentAlpha", agentFaction: "Enlightened", level: 16, lifetimeAP: 30005000, distanceWalked: 103 }),
		user1
	);
	assert.deepEqual(belowThresholdRes, { level: "+1", ap: "+5000" });

	const statusBeforeQualify = await evt.getUserStatus(user1.id);
	assert.equal(statusBeforeQualify.agentName, "AgentAlpha");
	assert.equal(statusBeforeQualify.checkedIn, false);
	assert.equal(statusBeforeQualify.qualifies, false);
	assert.equal(statusBeforeQualify.apGained, 5000);

	// 2nd-stat with AP gain >= 10000 AND recursion (level 15 -> 1)
	const qualifiedRes = await evt.submit(
		makeStatBlock({ agentName: "AgentAlpha", agentFaction: "Enlightened", level: 1, lifetimeAP: 30010000, distanceWalked: 105 }),
		user1
	);
	assert.deepEqual(qualifiedRes, { level: "Recursed", ap: "+10000 ✅ " });

	// Still not qualified until marked participated (checkedIn)
	const statusUnchecked = await evt.getUserStatus(user1.id);
	assert.equal(statusUnchecked.checkedIn, false);
	assert.equal(statusUnchecked.qualifies, false);
	assert.equal(statusUnchecked.apGained, 10000);
});

test("EventHandlers check-in, restock/passcode qualification, reminders, broadcastPasscode, and setSheet", async (t) => {
	const now = Date.now();
	const sheetState: MockSheetState = {
		rows: [],
		subStatHeader: "XM Collected",
		spreadsheetName: "IFS HK Restock Sheet",
	};
	const restoreFetch = installSheetsFetchStub(sheetState);
	const { instances, tgCalls } = createTestInstances();
	t.after(async () => {
		restoreFetch();
		await instances.server.close();
	});

	// Event already in restock window
	const evt = new EventHandlers(instances, {
		eventID: 77,
		details: makeEventDetails({
			restockTime: new Date(now - 5 * 60 * 1000),
			restockEndTime: new Date(now + 25 * 60 * 1000),
			passcodeEndTime: new Date(now + 30 * 60 * 1000),
		}),
	});
	await evt.initSync();

	// setSheet: invalid URL -> SHEET_NOT_FOUND
	assert.deepEqual(await evt.setSheet("https://example.com/not-a-sheet"), { ok: false, error: "SHEET_NOT_FOUND" });

	// setSheet: 403 -> SHEET_ACCESS_DENIED
	sheetState.statusOverride = 403;
	assert.deepEqual(
		await evt.setSheet("https://docs.google.com/spreadsheets/d/sheet-77/edit#gid=0"),
		{ ok: false, error: "SHEET_ACCESS_DENIED" }
	);

	// setSheet: 404 -> SHEET_NOT_FOUND
	sheetState.statusOverride = 404;
	assert.deepEqual(
		await evt.setSheet("https://docs.google.com/spreadsheets/d/sheet-77/edit#gid=0"),
		{ ok: false, error: "SHEET_NOT_FOUND" }
	);

	// setSheet: success picks up O1 subStat ("XM Collected")
	sheetState.statusOverride = undefined;
	const setRes = await evt.setSheet("https://docs.google.com/spreadsheets/d/sheet-77/edit#gid=0");
	assert.deepEqual(setRes, { ok: true, sid: "sheet-77", subStat: "XM Collected" });

	const tgQualified: UserInfo = { id: 20001, username: "tg_ok", language_code: "en" };
	const tgNoEnd: UserInfo = { id: 20002, username: "tg_noend", language_code: "en" };
	const tgLowAp: UserInfo = { id: 20003, username: "tg_low", language_code: "en" };
	const httpQualified: UserInfo = { id: "uuid-http-user-1", language_code: "zh-HK" };

	const statWithXm = (agentName: string, ap: number): string =>
		makeStatBlock({
			agentName,
			lifetimeAP: ap,
			extraHeaders: ["XM Collected"],
			extraValues: [5000],
		});

	// 1st stats for all 4 users
	await evt.submit(statWithXm("QualTg", 100000), tgQualified);
	await evt.submit(statWithXm("NoEndTg", 100000), tgNoEnd);
	await evt.submit(statWithXm("LowApTg", 100000), tgLowAp);
	await evt.submit(statWithXm("QualHttp", 100000), httpQualified);

	// 2nd stats
	await evt.submit(statWithXm("QualTg", 115000), tgQualified);
	await evt.submit(statWithXm("LowApTg", 105000), tgLowAp);
	await evt.submit(statWithXm("QualHttp", 120000), httpQualified);

	// markParticipated
	assert.equal(await evt.markParticipated("NonExistentAgent"), "Agent not found!");
	assert.equal(await evt.markParticipated("QualTg"), 20001);
	assert.equal(await evt.markParticipated("QualTg"), true, "Second markParticipated should return true");
	assert.equal(await evt.markParticipated("LowApTg"), 20003);
	assert.equal(await evt.markParticipated("QualHttp"), "uuid-http-user-1");

	// getParticipatedList includes numeric IDs (and NaN for uuid) where col A === TRUE
	const participated = await evt.getParticipatedList();
	assert.equal(participated.length, 3);

	// getReminderRecipients separates noEndStat vs notMeeting
	const reminders = await evt.getReminderRecipients();
	assert.deepEqual(reminders.noEndStat, [{ id: 20002, agentName: "NoEndTg" }]);
	assert.deepEqual(reminders.notMeeting, [{ id: 20003, agentName: "LowApTg" }]);

	// getPasscodeRecipients only includes checked-in + >=10k AP + numeric Telegram IDs
	const recipients = await evt.getPasscodeRecipients();
	assert.deepEqual(recipients, [{ id: 20001, agentName: "QualTg" }]);

	// Set passcode and verify getUserStatus returns passcode during restock window
	evt.passcode = "IFS-HK-PASS-2026";
	const httpStatus = await evt.getUserStatus("uuid-http-user-1");
	assert.equal(httpStatus.checkedIn, true);
	assert.equal(httpStatus.qualifies, true);
	assert.equal(httpStatus.apGained, 20000);
	assert.equal(httpStatus.passcode, "IFS-HK-PASS-2026");

	const lowStatus = await evt.getUserStatus(20003);
	assert.equal(lowStatus.qualifies, false);
	assert.equal(lowStatus.passcode, undefined);

	// broadcastPasscode sends once per agent (idempotent)
	await evt.broadcastPasscode();
	await evt.broadcastPasscode();
	const passcodeSends = tgCalls.filter((c) => c.method === "sendMessage" && c.args[0] === 20001);
	assert.equal(passcodeSends.length, 1);

	// Verify message tracking & chunking on collectMessageDeletions
	evt.noteMessage(20001, 501);
	evt.noteMessage(20001, 502);
	const deletions = evt.collectMessageDeletions();
	assert.equal(deletions.length, 1);
	assert.equal(deletions[0]?.chat_id, 20001);
	assert.ok(deletions[0]?.message_ids.includes(501));
	assert.ok(deletions[0]?.message_ids.includes(502));
});

test("EventHandlers getUserStatus omits passcode before restockTime even when qualified", async (t) => {
	const now = Date.now();
	const sheetState: MockSheetState = {
		rows: [],
		subStatHeader: "Distance Walked",
		spreadsheetName: "Future Restock",
	};
	const restoreFetch = installSheetsFetchStub(sheetState);
	const { instances } = createTestInstances();
	t.after(async () => {
		restoreFetch();
		await instances.server.close();
	});

	const evt = new EventHandlers(instances, {
		eventID: 88,
		sheetID: "sheet-88",
		passcode: "SECRET-BEFORE-RESTOCK",
		details: makeEventDetails({
			restockTime: new Date(now + 60 * 60 * 1000),
			restockEndTime: new Date(now + 90 * 60 * 1000),
		}),
	});
	await evt.initSync();

	const user: UserInfo = { id: 30001, language_code: "en" };
	await evt.submit(makeStatBlock({ agentName: "EarlyAgent", lifetimeAP: 100000 }), user);
	await evt.submit(makeStatBlock({ agentName: "EarlyAgent", lifetimeAP: 120000 }), user);
	await evt.markParticipated("EarlyAgent");

	const status = await evt.getUserStatus(user.id);
	assert.equal(status.checkedIn, true);
	assert.equal(status.qualifies, true);
	assert.equal(status.passcode, undefined, "Passcode must not be exposed before restockTime");
});

test("EventApp lifecycle: creation, lookup, current-event filtering, leader sighting, and destruction", async (t) => {
	// Preserve any existing "events" row in storage.db so this test never pollutes state
	const db = new DatabaseSync(storageDbPath);
	let previousEventsJson: string | null = null;
	try {
		const row = db.prepare(`SELECT value FROM "events" WHERE id = 1`).get() as { value?: string } | undefined;
		if (row && typeof row.value === "string") previousEventsJson = row.value;
		db.exec(`CREATE TABLE IF NOT EXISTS "events" (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL DEFAULT '{}')`);
		db.exec(`INSERT OR REPLACE INTO "events" (id, value) VALUES (1, '{}')`);
	} catch {
		// Table did not exist yet; EventApp will create it
	}

	// Mock setTimeout so EventApp's 15s scheduleSave and destroy/reminder timers never hang the test runner
	t.mock.timers.enable({ apis: ["setTimeout"] });

	const { instances, tgCalls } = createTestInstances();
	instances.events = undefined;

	t.after(async () => {
		t.mock.timers.reset();
		for (const fn of instances.onclose) {
			await fn();
		}
		await instances.server.close();
		if (previousEventsJson !== null) {
			db.prepare(`UPDATE "events" SET value = ? WHERE id = 1`).run(previousEventsJson);
		} else {
			db.exec(`DELETE FROM "events"`);
			db.exec(`INSERT OR IGNORE INTO "events" (id, value) VALUES (1, '{}')`);
		}
		db.close();
	});

	const eventApp = new EventApp(instances);
	instances.events = eventApp;
	await eventApp.initSync();

	// Missing eventID for non-test throws
	assert.throws(() => eventApp.createNewEvent({}), /Event ID is required/);

	// Create normal event with sheetID
	const now = Date.now();
	const activeEvent = eventApp.createNewEvent({
		eventID: 501,
		sheetID: "sheet-501",
		details: makeEventDetails({
			title: "Active HK IFS",
			passcodeStartTime: new Date(now - 10 * 60 * 1000),
			restockTime: new Date(now + 60 * 60 * 1000),
			passcodeEndTime: new Date(now + 120 * 60 * 1000),
		}),
	});
	await activeEvent.initSync();

	// Duplicate non-test eventID throws
	assert.throws(() => eventApp.createNewEvent({ eventID: 501, details: makeEventDetails() }), /already exists/);

	// Event without sheetID is excluded from getCurrentEvent()
	const noSheetEvent = eventApp.createNewEvent({
		eventID: 502,
		details: makeEventDetails({ title: "No Sheet IFS" }),
	});
	await noSheetEvent.initSync();

	// Test event auto-assigns id = 1
	const testEvent = eventApp.createNewEvent({
		isTest: { username: "TesterLead" },
	});
	await testEvent.initSync();
	assert.equal(testEvent.id, 1);
	assert.equal(testEvent.isTest, true);

	// Lookup by number or string
	assert.equal(eventApp.getEvent(501), activeEvent);
	assert.equal(eventApp.getEvent("501"), activeEvent);
	assert.equal(eventApp.getEvent(99999), null);

	// getCurrentEvent returns only active events with a sheetID
	const current = eventApp.getCurrentEvent();
	assert.deepEqual(
		current.map((e) => e.id),
		[501]
	);

	// getLeaderEvents is case-insensitive
	assert.equal(eventApp.getLeaderEvents("ENLLEAD").length, 2);
	assert.equal(eventApp.getLeaderEvents("testerlead").length, 1);

	// noteLeaderSight records numeric leader ID
	eventApp.noteLeaderSight({ id: 777001, username: "EnlLead" });
	assert.equal(activeEvent.details.leaderEnl.id, 777001);

	// destroyEvent removes event and deletes tracked messages
	activeEvent.noteMessage(777001, 9001);
	eventApp.destroyEvent(501);
	assert.equal(eventApp.getEvent(501), null);
	// Flush microtask for #deleteEventMessages
	await Promise.resolve();
	assert.ok(
		tgCalls.some((c) => c.method === "deleteMessages" && c.args[0] === 777001),
		"Expected destroyEvent to call deleteMessages for tracked messages"
	);
});

test("F-016 regression: parseStatBlock does not mutate knownKeys and uses null-prototype output", () => {
	const knownKeys = ["Time Span", "Agent Name", "Agent Faction", "Level", "Lifetime AP", "Distance Walked"];
	const snapshot = [...knownKeys];

	for (let i = 0; i < 50; i++) {
		const bogusHeader = `Bogus Header ${i}`;
		const payload = `Time Span\t${bogusHeader}\nALL TIME\t${i}`;
		const res = parseStatBlock(payload, knownKeys);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(Object.getPrototypeOf(res.values), null, "Expected parsed values to have null prototype");
		}
	}

	assert.deepEqual(knownKeys, snapshot, "knownKeys must not be mutated by untrusted stat submissions");
});

test("F-016 regression: handleQueue serializes 10 concurrent tasks with max active concurrency === 1", async (t) => {
	const { instances } = createTestInstances();
	t.after(async () => {
		await instances.server.close();
	});

	const evt = new EventHandlers(instances, {
		eventID: 99,
		isTest: { username: "mutexlead" },
	});
	await evt.initSync();

	let active = 0;
	let maxActive = 0;

	const tasks = Array.from({ length: 10 }, async (_, idx) => {
		const release = await evt.handleQueue();
		try {
			active++;
			if (active > maxActive) maxActive = active;
			// Yield across macrotasks and microtasks to expose race windows
			await new Promise((resolve) => setTimeout(resolve, idx % 2 === 0 ? 5 : 1));
		} finally {
			active--;
			release();
		}
	});

	await Promise.all(tasks);
	assert.equal(maxActive, 1, `Expected max active concurrency to be 1, got ${maxActive}`);
});

