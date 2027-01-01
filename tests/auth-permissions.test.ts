import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import Fastify from "fastify";
import HTTPToken from "../server/http/token.ts";
import HTTPApps from "../server/http/index.ts";
import TelegramUtils from "../server/telegram/utils.ts";
import TelegramHandlers from "../server/telegram/handlers/index.ts";
import TelegramApp from "../server/telegram/index.ts";
import I18n from "../server/i18n/index.ts";
import type {
	AppInstances,
	EventDetails,
	EventHandlerLike,
	EventInitOptions,
	TelegramApiResult,
	TelegramMessageResult,
	TelegramMethodsLike,
	UserInfo,
} from "../server/types.ts";

function flushImmediate(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function makeFakeEvent(opts: {
	id: number;
	leaderUsername: string;
	inPasscodeWindow?: boolean;
}): {
	evt: EventHandlerLike;
	calls: { markParticipated: string[]; setSheet: string[]; passcodeSets: Array<string | undefined> };
} {
	const now = Date.now();
	const details: EventDetails = {
		eventDateTime: new Date(now),
		title: `IFS Event ${opts.id}`,
		timezone: "UTC+8",
		passcodeStartTime: new Date(opts.inPasscodeWindow === false ? now + 60_000 : now - 60_000),
		mediaEndTime: new Date(now + 60 * 60_000),
		restockTime: new Date(now + 60 * 60_000),
		restockEndTime: new Date(now + 90 * 60_000),
		passcodeEndTime: new Date(now + 90 * 60_000),
		leaderEnl: { name: "Leader", username: opts.leaderUsername.toLowerCase(), id: null },
		leaderRes: { name: "ResLeader", username: "resleader", id: null },
		baseIntel: null,
		baseGoogle: null,
		restockIntel: null,
		restockGoogle: null,
		channel: null,
	};

	const calls = {
		markParticipated: [] as string[],
		setSheet: [] as string[],
		passcodeSets: [] as Array<string | undefined>,
	};

	let currentPasscode: string | undefined;

	const evt: EventHandlerLike = {
		id: opts.id,
		isTest: false,
		sheetID: null,
		details,
		get passcode() {
			return currentPasscode;
		},
		set passcode(val: string | undefined) {
			currentPasscode = val;
			calls.passcodeSets.push(val);
		},
		async initSync() {
			return true;
		},
		setLeaderID() {},
		async setSheet(url: string) {
			calls.setSheet.push(url);
			return { ok: true, sid: "sid-1", subStat: "Distance Walked" };
		},
		async submit() {
			return { agentName: "AgentA", agentFaction: "Enlightened" };
		},
		async markParticipated(agentName: string) {
			calls.markParticipated.push(agentName);
			return "ok-uuid";
		},
		async getParticipatedList() {
			return [];
		},
		getSentCheckinQrCode() {
			return null;
		},
		sentCheckinQrCodeDeleted() {},
		noteMessage() {},
		collectMessageDeletions() {
			return [];
		},
		async getCheckinQrDataUrl() {
			return "data:image/png;base64,AA==";
		},
		async sendCheckinQRCode() {},
		async getReminderRecipients() {
			return { noEndStat: [], notMeeting: [] };
		},
		getLanguageCode() {
			return "en";
		},
		async getPasscodeRecipients() {
			return [];
		},
		async broadcastPasscode() {},
		async getUserStatus() {
			return { agentName: null, agentFaction: null, checkedIn: false, qualifies: false, apGained: null };
		},
		exportSaveData() {
			return {
				sheetID: null,
				eventID: opts.id,
				subStat: "Distance Walked",
				isTest: false,
				details,
				users: {},
				qrcodes: {},
				passcode: currentPasscode,
				sentPasscode: {},
				messages: {},
			};
		},
	};

	return { evt, calls };
}

test("HTTPToken boundary cases: tampered payload/signature, wrong secret, malformed payloads, and cookie parsing", async (t) => {
	const prevBotToken = process.env.TG_BOT_TOKEN;
	t.after(() => {
		process.env.TG_BOT_TOKEN = prevBotToken;
	});

	process.env.TG_BOT_TOKEN = "secret-alpha-token";
	const tokenMgrA = new HTTPToken();

	process.env.TG_BOT_TOKEN = "secret-beta-token";
	const tokenMgrB = new HTTPToken();

	const issued = tokenMgrA.issue("en");
	assert.equal(issued.languageCode, "en");
	assert.deepEqual(tokenMgrA.verify(issued.token), { id: issued.id, languageCode: "en" });

	// Default language falls back to zh-HK
	const defaultLang = tokenMgrA.issue();
	assert.equal(defaultLang.languageCode, "zh-HK");

	// Wrong secret rejects token signed by another secret
	assert.equal(tokenMgrB.verify(issued.token), null);

	// Tampered payload with original signature -> rejected
	const [header = "", body = "", sig = ""] = issued.token.split(".");
	const tamperedBody = Buffer.from(JSON.stringify({ sub: "forged-user", iat: Date.now(), lang: "en" })).toString("base64url");
	assert.equal(tokenMgrA.verify(`${header}.${tamperedBody}.${sig}`), null);

	// Truncated / extended signature (tests timingSafeEqual length mismatch safety)
	assert.equal(tokenMgrA.verify(`${header}.${body}.${sig.slice(0, 10)}`), null);
	assert.equal(tokenMgrA.verify(`${header}.${body}.${sig}EXTRA`), null);

	// Empty parts -> rejected
	assert.equal(tokenMgrA.verify(`.${body}.${sig}`), null);
	assert.equal(tokenMgrA.verify(`${header}..${sig}`), null);
	assert.equal(tokenMgrA.verify(`${header}.${body}.`), null);

	// Valid HMAC signature over malformed/invalid payload JSON or missing/empty sub
	const keyA = crypto.createHash("sha256").update("secret-alpha-token").digest();
	const signA = (input: string): string => crypto.createHmac("sha256", keyA).update(input, "utf-8").digest("base64url");

	const invalidJsonBody = Buffer.from("{not-valid-json", "utf-8").toString("base64url");
	assert.equal(tokenMgrA.verify(`${header}.${invalidJsonBody}.${signA(`${header}.${invalidJsonBody}`)}`), null);

	const emptySubBody = Buffer.from(JSON.stringify({ sub: "", iat: Date.now() })).toString("base64url");
	assert.equal(tokenMgrA.verify(`${header}.${emptySubBody}.${signA(`${header}.${emptySubBody}`)}`), null);

	const numericSubBody = Buffer.from(JSON.stringify({ sub: 12345, iat: Date.now() })).toString("base64url");
	assert.equal(tokenMgrA.verify(`${header}.${numericSubBody}.${signA(`${header}.${numericSubBody}`)}`), null);

	// Valid payload without lang yields languageCode: undefined
	const noLangBody = Buffer.from(JSON.stringify({ sub: "user-no-lang", iat: Date.now() })).toString("base64url");
	assert.deepEqual(tokenMgrA.verify(`${header}.${noLangBody}.${signA(`${header}.${noLangBody}`)}`), {
		id: "user-no-lang",
		languageCode: undefined,
	});

	// Cookie parsing edge cases
	assert.equal(tokenMgrA.readCookie(null), null);
	assert.equal(tokenMgrA.readCookie(undefined), null);
	assert.equal(tokenMgrA.readCookie({ headers: {} }), null);
	assert.equal(tokenMgrA.readCookie({ headers: { cookie: "malformed_no_equals; my_ifs_token=nope" } }), null);
	assert.equal(
		tokenMgrA.readCookie({
			headers: { cookie: `first=1; invalid_segment; ifs_token=${encodeURIComponent(issued.token)}; last=2` },
		}),
		issued.token
	);

	// setCookieHeader SameSite variants
	const server = Fastify({ logger: false });
	t.after(async () => {
		await server.close();
	});
	server.get("/none", (_req, reply) => {
		tokenMgrA.setCookieHeader(reply, "tok", { sameSite: "None" });
		return reply.code(200).send({ ok: true });
	});
	server.get("/empty", (_req, reply) => {
		tokenMgrA.setCookieHeader(reply, "tok", { sameSite: "" });
		return reply.code(200).send({ ok: true });
	});
	const resNone = await server.inject({ method: "GET", url: "/none" });
	assert.match(String(resNone.headers["set-cookie"]), /SameSite=None/);
	const resEmpty = await server.inject({ method: "GET", url: "/empty" });
	assert.doesNotMatch(String(resEmpty.headers["set-cookie"]), /SameSite=/);
});

test("TelegramUtils GLOBAL_ADMIN_IDS parsing, chat_info classification, and chatTextType detection", async (t) => {
	const prevAdmins = process.env.GLOBAL_ADMIN_IDS;
	const server = Fastify({ logger: false });
	t.after(async () => {
		process.env.GLOBAL_ADMIN_IDS = prevAdmins;
		await server.close();
	});

	const baseInstances: AppInstances = {
		server,
		onclose: [],
		google: {
			async getServiceAccountToken() {
				return "tok";
			},
			clearCachedToken() {},
		},
		i18n: new I18n(),
	};

	// Unset GLOBAL_ADMIN_IDS -> nobody is admin
	delete process.env.GLOBAL_ADMIN_IDS;
	const utilsEmpty = new TelegramUtils(baseInstances);
	assert.equal(utilsEmpty.isGlobalAdmin({ id: 1001 }), false);

	// Mixed valid/invalid array entries -> keeps numbers and strings only
	process.env.GLOBAL_ADMIN_IDS = JSON.stringify([1001, "2002", true, null, { id: 3003 }]);
	const utilsMixed = new TelegramUtils(baseInstances);
	assert.equal(utilsMixed.isGlobalAdmin({ id: 1001 }), true);
	assert.equal(utilsMixed.isGlobalAdmin({ id: "1001" }), false);
	assert.equal(utilsMixed.isGlobalAdmin({ id: "2002" }), true);
	assert.equal(utilsMixed.isGlobalAdmin({ id: 3003 }), false);

	// Non-array JSON -> empty set
	process.env.GLOBAL_ADMIN_IDS = JSON.stringify({ id: 1001 });
	const utilsNonArray = new TelegramUtils(baseInstances);
	assert.equal(utilsNonArray.isGlobalAdmin({ id: 1001 }), false);

	// chat_info classification
	assert.equal(
		utilsMixed.chat_info({
			callback_query: {
				id: "1",
				from: { id: 1 },
				message: { message_id: 1, chat: { id: 1 } },
				data: "close",
			},
		}).type,
		"callback_query"
	);
	assert.equal(
		utilsMixed.chat_info({
			message: {
				message_id: 2,
				chat: { id: 1 },
				text: "/test",
				entities: [{ type: "bot_command", offset: 0, length: 5 }],
			},
		}).type,
		"command"
	);
	assert.equal(
		utilsMixed.chat_info({
			message: { message_id: 3, chat: { id: 1 }, text: "hello" },
		}).type,
		"message"
	);
	assert.equal(utilsMixed.chat_info({}).type, "other");

	// chatTextType
	assert.equal(utilsMixed.chatTextType("Time Span\tAgent Name\nALL TIME\tA"), "stat");
	assert.equal(utilsMixed.chatTextType("https://docs.google.com/spreadsheets/d/abc/edit"), "sheet");
	assert.equal(utilsMixed.chatTextType("just normal text"), "other");
});

test("TelegramHandlers permission gates: admin vs non-admin, leader vs non-leader, private vs group chat, and callback auth", async (t) => {
	const prevAdmins = process.env.GLOBAL_ADMIN_IDS;
	const prevBotUsername = process.env.TG_BOT_USERNAME;
	process.env.GLOBAL_ADMIN_IDS = JSON.stringify([9001]);
	process.env.TG_BOT_USERNAME = "IFSAuthBot";

	const server = Fastify({ logger: false });
	t.after(async () => {
		process.env.GLOBAL_ADMIN_IDS = prevAdmins;
		process.env.TG_BOT_USERNAME = prevBotUsername;
		await server.close();
	});

	const sentMessages: Array<{ chat_id: number | string; text: string }> = [];
	const editedMessages: Array<{ chat_id: number | string; message_id: number; text: string }> = [];
	const createdEvents: EventInitOptions[] = [];
	const destroyedEvents: number[] = [];

	const methods: TelegramMethodsLike = {
		async sendMessage(chat_id, text): Promise<TelegramApiResult<TelegramMessageResult>> {
			sentMessages.push({ chat_id, text });
			return { ok: true, result: { message_id: 500 } };
		},
		async sendChatAction(): Promise<TelegramApiResult> {
			return { ok: true };
		},
		async sendPhotoFile(): Promise<TelegramApiResult<TelegramMessageResult>> {
			return { ok: true, result: { message_id: 501 } };
		},
		async editMessageText(chat_id, message_id, text): Promise<TelegramApiResult<TelegramMessageResult>> {
			editedMessages.push({ chat_id, message_id, text });
			return { ok: true, result: { message_id } };
		},
		async deleteMessage(): Promise<TelegramApiResult> {
			return { ok: true };
		},
		async deleteMessages(): Promise<TelegramApiResult> {
			return { ok: true };
		},
	};

	const { evt: leaderEvt, calls: leaderEvtCalls } = makeFakeEvent({
		id: 55,
		leaderUsername: "eventleader",
		inPasscodeWindow: true,
	});

	const instances: AppInstances & { telegram?: AppInstances["telegram"] & { utils?: TelegramUtils } } = {
		server,
		onclose: [],
		google: {
			async getServiceAccountToken() {
				return "tok";
			},
			clearCachedToken() {},
		},
		i18n: new I18n(),
		events: {
			initSync: async () => true,
			createNewEvent(opt) {
				createdEvents.push(opt);
				return leaderEvt;
			},
			noteLeaderSight() {},
			getLeaderEvents(username) {
				return username.toLowerCase() === "eventleader" ? [leaderEvt] : [];
			},
			getCurrentEvent() {
				return [leaderEvt];
			},
			getEvent(id) {
				return Number(id) === 55 ? leaderEvt : null;
			},
			destroyEvent(id) {
				destroyedEvents.push(id);
			},
			scheduleSave() {},
		},
	};

	const utils = new TelegramUtils(instances);
	instances.telegram = { BOT_USERNAME: "IFSAuthBot", BOT_USERID: 1, methods, utils };
	const handlers = new TelegramHandlers(instances);

	const adminUser: UserInfo = { id: 9001, username: "superadmin", language_code: "en" };
	const regularUser: UserInfo = { id: 9002, username: "regularuser", language_code: "en" };
	const leaderUser: UserInfo = { id: 9003, username: "EventLeader", language_code: "en" };

	let msgId = 1000;

	// 1. /test command: non-admin in private chat -> rejected
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9002, type: "private" },
			from: regularUser,
			text: "/test",
			entities: [{ type: "bot_command", offset: 0, length: 5 }],
		},
	});
	await flushImmediate();
	assert.equal(createdEvents.length, 0, "Non-admin must not be able to create a test event");

	// 2. /test command: admin in group chat -> rejected (private-chat-only)
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: -100555, type: "supergroup" },
			from: adminUser,
			text: "/test",
			entities: [{ type: "bot_command", offset: 0, length: 5 }],
		},
	});
	await flushImmediate();
	assert.equal(createdEvents.length, 0, "Admin /test in group chat must be rejected");

	// 3. /test command addressed to another bot -> ignored
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9001, type: "private" },
			from: adminUser,
			text: "/test@SomeOtherBot",
			entities: [{ type: "bot_command", offset: 0, length: 18 }],
		},
	});
	await flushImmediate();
	assert.equal(createdEvents.length, 0, "Command addressed to another bot must be ignored");

	// 4. /test command: global admin in private chat -> allowed
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9001, type: "private" },
			from: adminUser,
			text: "/test",
			entities: [{ type: "bot_command", offset: 0, length: 5 }],
		},
	});
	await flushImmediate();
	assert.equal(createdEvents.length, 1);
	assert.deepEqual(createdEvents[0], { isTest: { username: "superadmin" } });

	// 5. /passcode command: group chat rejected, non-leader ignored, leader allowed
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: -100555, type: "supergroup" },
			from: leaderUser,
			text: "/passcode GROUPCODE",
			entities: [{ type: "bot_command", offset: 0, length: 9 }],
		},
	});
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9002, type: "private" },
			from: regularUser,
			text: "/passcode HACKCODE",
			entities: [{ type: "bot_command", offset: 0, length: 9 }],
		},
	});
	await flushImmediate();
	assert.equal(leaderEvtCalls.passcodeSets.length, 0);

	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9003, type: "private" },
			from: leaderUser,
			text: "/passcode REALCODE",
			entities: [{ type: "bot_command", offset: 0, length: 9 }],
		},
	});
	await flushImmediate();
	assert.deepEqual(leaderEvtCalls.passcodeSets, ["REALCODE"]);

	// 6. /start checkin-55-AgentX: non-leader ignored, leader allowed
	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9002, type: "private" },
			from: regularUser,
			text: "/start checkin-55-AgentX",
			entities: [{ type: "bot_command", offset: 0, length: 6 }],
		},
	});
	await flushImmediate();
	assert.equal(leaderEvtCalls.markParticipated.length, 0);

	await handlers.command({
		type: "command",
		message: {
			message_id: ++msgId,
			chat: { id: 9003, type: "private" },
			from: leaderUser,
			text: "/start checkin-55-AgentX",
			entities: [{ type: "bot_command", offset: 0, length: 6 }],
		},
	});
	await flushImmediate();
	assert.deepEqual(leaderEvtCalls.markParticipated, ["AgentX"]);

	// 7. Callback query authorization: non-leader sheet_55 denied, leader sheet_55 allowed
	const nonLeaderCbRes = await handlers.callback_query({
		type: "callback_query",
		callback_query: {
			id: "cb-sheet-unauth",
			from: regularUser,
			data: "sheet_55",
			message: {
				message_id: 201,
				chat: { id: 9002, type: "private" },
				reply_to_message: {
					message_id: 200,
					chat: { id: 9002, type: "private" },
					text: "https://docs.google.com/spreadsheets/d/abc/edit",
				},
			},
		},
	});
	assert.deepEqual(nonLeaderCbRes, { method: "answerCallbackQuery", callback_query_id: "cb-sheet-unauth" });
	await flushImmediate();
	assert.equal(leaderEvtCalls.setSheet.length, 0, "Non-leader callback must not set sheet");
	assert.ok(
		editedMessages.some((m) => m.message_id === 201 && m.text === instances.i18n.t(regularUser, "error.event_not_found")),
		"Expected event_not_found edit for unauthorized sheet callback"
	);

	await handlers.callback_query({
		type: "callback_query",
		callback_query: {
			id: "cb-sheet-auth",
			from: leaderUser,
			data: "sheet_55",
			message: {
				message_id: 202,
				chat: { id: 9003, type: "private" },
				reply_to_message: {
					message_id: 199,
					chat: { id: 9003, type: "private" },
					text: "https://docs.google.com/spreadsheets/d/valid-id/edit",
				},
			},
		},
	});
	await flushImmediate();
	assert.deepEqual(leaderEvtCalls.setSheet, ["https://docs.google.com/spreadsheets/d/valid-id/edit"]);

	// 8. Callback query without value for non-close command -> false
	const missingValCb = await handlers.callback_query({
		type: "callback_query",
		callback_query: {
			id: "cb-noval",
			from: leaderUser,
			data: "passcode",
			message: { message_id: 203, chat: { id: 9003, type: "private" } },
		},
	});
	assert.equal(missingValCb, false);

	// 9. Message handler scoping: group chat stat/sheet messages are ignored
	const sentBeforeGroup = sentMessages.length;
	await handlers.message({
		type: "message",
		message: {
			message_id: ++msgId,
			chat: { id: -100555, type: "supergroup" },
			from: regularUser,
			text: "Time Span\tAgent Name\nALL TIME\tGroupAgent",
		},
	});
	await handlers.message({
		type: "message",
		message: {
			message_id: ++msgId,
			chat: { id: -100555, type: "supergroup" },
			from: leaderUser,
			text: "https://docs.google.com/spreadsheets/d/group-sheet/edit",
		},
	});
	await flushImmediate();
	assert.equal(sentMessages.length, sentBeforeGroup, "Group chat stat/sheet messages must be ignored");
	assert.equal(leaderEvtCalls.setSheet.length, 1, "Group chat sheet message must not call setSheet");
	assert.equal(destroyedEvents.length, 0);
});

test("F-013 regression: webhook returns 401 on missing/wrong secret and malformed /new & /start cause zero unhandled rejections", async (t) => {
	const prevAdmins = process.env.GLOBAL_ADMIN_IDS;
	process.env.GLOBAL_ADMIN_IDS = "[]";
	const server = Fastify({ logger: false });
	const origFetch = globalThis.fetch;
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);

	let capturedSecretToken = "";
	const outboundCalls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		outboundCalls.push(url);
		if (url.endsWith("/deleteWebhook")) return Response.json({ ok: true, result: true });
		if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 1, username: "IFSAuthBot", first_name: "IFSAuthBot" } });
		if (url.endsWith("/setWebhook")) {
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { secret_token?: string }) : {};
			capturedSecretToken = body.secret_token ?? "";
			return Response.json({ ok: true, result: true, description: "Webhook was set" });
		}
		if (
			url.endsWith("/setMyDefaultAdministratorRights") ||
			url.endsWith("/deleteMyAllCommands") ||
			url.endsWith("/deleteMyCommands") ||
			url.endsWith("/sendMessage")
		) {
			return Response.json({ ok: true, result: { message_id: 999 } });
		}
		throw new Error(`Unexpected outbound fetch: ${url}`);
	}) as typeof fetch;

	t.after(async () => {
		if (prevAdmins === undefined) delete process.env.GLOBAL_ADMIN_IDS;
		else process.env.GLOBAL_ADMIN_IDS = prevAdmins;
		process.off("unhandledRejection", onUnhandled);
		globalThis.fetch = origFetch;
		await server.close();
	});

	const createdEvents: EventInitOptions[] = [];
	const instances: AppInstances = {
		server,
		onclose: [],
		google: {
			async getServiceAccountToken() {
				return "tok";
			},
			clearCachedToken() {},
		},
		i18n: new I18n(),
		events: {
			initSync: async () => true,
			createNewEvent(opt) {
				createdEvents.push(opt);
				return makeFakeEvent({ id: 1, leaderUsername: "leader" }).evt;
			},
			noteLeaderSight() {},
			getLeaderEvents() {
				return [];
			},
			getCurrentEvent() {
				return [];
			},
			getEvent() {
				return null;
			},
			destroyEvent() {},
			scheduleSave() {},
		},
	};

	const tg = new TelegramApp(instances, {
		url: "https://bot.example.com",
		token: "test-token",
		endpoint: "telegram",
		allowed_updates: ["message", "callback_query"],
	});
	instances.telegram = tg;
	await tg.initedSync();
	assert.ok(capturedSecretToken.length > 0, "Expected webhook secret token to be generated and registered");

	const malformedNewUpdate = {
		update_id: 101,
		message: {
			message_id: 10,
			chat: { id: 42, type: "private" },
			from: { id: 42, username: "alice", language_code: "en" },
			text: "/new foo https://fevgames.net/ifs/event/?e=1",
			entities: [{ type: "bot_command", offset: 0, length: 4 }],
		},
	};

	// (i) Missing secret token -> 401
	const missingRes = await server.inject({
		method: "POST",
		url: "/telegram",
		payload: malformedNewUpdate,
	});
	assert.equal(missingRes.statusCode, 401, "Missing secret token must return 401");

	// (i) Wrong secret token -> 401
	const wrongRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
		payload: malformedNewUpdate,
	});
	assert.equal(wrongRes.statusCode, 401, "Wrong secret token must return 401");

	// (ii) Valid secret + malformed /new URL -> 200, no event created, no unhandled rejection
	const badNewRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": capturedSecretToken },
		payload: malformedNewUpdate,
	});
	assert.equal(badNewRes.statusCode, 200);
	await flushImmediate();
	await flushImmediate();
	assert.equal(createdEvents.length, 0, "Malformed /new URL must not create an event");

	// (ii) Valid secret + malformed /start checkin-1-%ZZ -> 200, no URIError unhandled rejection
	const badStartRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": capturedSecretToken },
		payload: {
			update_id: 102,
			message: {
				message_id: 11,
				chat: { id: 42, type: "private" },
				from: { id: 42, username: "alice", language_code: "en" },
				text: "/start checkin-1-%ZZ",
				entities: [{ type: "bot_command", offset: 0, length: 6 }],
			},
		},
	});
	assert.equal(badStartRes.statusCode, 200);
	await flushImmediate();
	await flushImmediate();

	assert.equal(unhandled.length, 0, `Expected zero unhandled rejections, got: ${String(unhandled[0])}`);
	assert.ok(
		outboundCalls.every((url) => url.startsWith("https://api.telegram.org/")),
		"Expected only stubbed Telegram API calls with zero external network calls"
	);
});

test("F-014 regression: expired ifs_token returns 401, malformed cookie returns 401, and valid /status sets no-store and Vary: Cookie", async (t) => {
	const prevBotToken = process.env.TG_BOT_TOKEN;
	process.env.TG_BOT_TOKEN = "f014-test-secret";
	const server = Fastify({ logger: false });
	t.after(async () => {
		if (prevBotToken === undefined) delete process.env.TG_BOT_TOKEN;
		else process.env.TG_BOT_TOKEN = prevBotToken;
		await server.close();
	});

	const { evt } = makeFakeEvent({ id: 55, leaderUsername: "eventleader", inPasscodeWindow: true });
	const instances = {
		server,
		events: {
			getCurrentEvent: () => [evt],
			getEvent: (id: number | string) => (String(id) === "55" ? evt : null),
		},
		i18n: new I18n(),
	};
	const http = new HTTPApps(instances);
	Object.assign(instances, { http });

	const validIssued = http.token.issue("en");
	const key = crypto.createHash("sha256").update("f014-test-secret").digest();
	const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const sign = (input: string): string => crypto.createHmac("sha256", key).update(input, "utf-8").digest("base64url");
	const expiredBody = Buffer.from(
		JSON.stringify({ sub: "expired-user", iat: Date.now() - 21_600_001, lang: "en" })
	).toString("base64url");
	const expiredToken = `${header}.${expiredBody}.${sign(`${header}.${expiredBody}`)}`;

	// Expired token (>6h old) -> 401 on /status and /submit
	const expiredStatusRes = await server.inject({
		method: "GET",
		url: "/api/events/55/status",
		headers: { cookie: `ifs_token=${encodeURIComponent(expiredToken)}` },
	});
	assert.equal(expiredStatusRes.statusCode, 401, "Expired token on /status must return 401");

	const expiredSubmitRes = await server.inject({
		method: "POST",
		url: "/api/events/55/submit",
		headers: {
			"content-type": "application/json",
			cookie: `ifs_token=${encodeURIComponent(expiredToken)}`,
		},
		payload: { stat: "Time Span\tAgent Name\nALL TIME\tAgentA" },
	});
	assert.equal(expiredSubmitRes.statusCode, 401, "Expired token on /submit must return 401");

	// Malformed percent-encoding in Cookie header -> 401 (not 500)
	const malformedCookieStatusRes = await server.inject({
		method: "GET",
		url: "/api/events/55/status",
		headers: { cookie: "ifs_token=%ZZ" },
	});
	assert.equal(malformedCookieStatusRes.statusCode, 401, "Malformed cookie percent-encoding must return 401, not 500");

	// Valid /status -> 200 with Cache-Control: no-store and Vary: Cookie
	const validStatusRes = await server.inject({
		method: "GET",
		url: "/api/events/55/status",
		headers: { cookie: `ifs_token=${encodeURIComponent(validIssued.token)}` },
	});
	assert.equal(validStatusRes.statusCode, 200);
	assert.equal(validStatusRes.headers["cache-control"], "no-store");
	assert.equal(validStatusRes.headers.vary, "Cookie");
});

test("F-027 regression: Telegram HTML messages escape untrusted values and never reflect raw Error details", async () => {
	const { default: TelegramCommandHandlers } = await import("../server/telegram/handlers/command.ts");
	const sent: Array<{ chat_id: number | string; text: string }> = [];
	const methods = {
		sendMessage: async (chat_id: number | string, text: string) => {
			sent.push({ chat_id, text });
			return { ok: true, result: { message_id: sent.length } };
		},
		editMessageText: async (chat_id: number | string, _message_id: number, text: string) => {
			sent.push({ chat_id, text });
			return { ok: true, result: { message_id: sent.length } };
		},
		deleteMessage: async () => ({ ok: true }),
		deleteMessages: async () => ({ ok: true }),
	};
	const i18n = new I18n();
	const now = Date.now();
	const xssAgent = `Agent<script>&"test"`;
	const xssTitle = `IFS <b onclick="x">Title</b> & Co`;
	const xssPasscode = `CODE<1>&"2"`;
	const secretErr = new Error("INTERNAL_DB_SECRET=<script>alert(1)</script>");

	let markMode: "string" | "throw" = "string";
	const { evt } = makeFakeEvent({ id: 77, leaderUsername: "eventleader", inPasscodeWindow: true });
	evt.details.title = xssTitle;
	evt.details.timezone = `UTC<+8>&"HK"`;
	evt.details.restockTime = new Date(now + 60 * 60 * 1000);
	evt.markParticipated = async () => {
		if (markMode === "throw") throw secretErr;
		return "ok";
	};

	const instances = {
		telegram: { methods, utils: undefined as unknown as TelegramUtils },
		events: {
			getLeaderEvents: () => [evt],
			getCurrentEvent: () => [evt],
			createNewEvent: () => ({
				...evt,
				initSync: async () => true,
				details: { ...evt.details },
			}),
			destroyEvent: () => {},
			scheduleSave: () => {},
		},
		i18n,
	};
	instances.telegram.utils = { isGlobalAdmin: () => true } as unknown as TelegramUtils;
	const cmd = new TelegramCommandHandlers(instances as unknown as ConstructorParameters<typeof TelegramCommandHandlers>[0]);
	const user = { id: 100, username: "eventleader", language_code: "en" };
	const chat = { id: 100, type: "private" as const };

	// 1. /start checkin with HTML metacharacters in agentName
	cmd.start(chat, user, {
		message_id: 1,
		content: `checkin-77-${encodeURIComponent(xssAgent)}`,
	});
	await flushImmediate();
	await flushImmediate();
	const checkinMsg = sent.at(-1)?.text ?? "";
	assert.ok(checkinMsg.includes("Agent&lt;script&gt;&amp;&quot;test&quot;"), `Expected escaped agentName, got: ${checkinMsg}`);
	assert.ok(!checkinMsg.includes("<script>"), `Unescaped <script> found in: ${checkinMsg}`);

	// 2. /start checkin throwing Error must not leak raw Error message or HTML
	markMode = "throw";
	cmd.start(chat, user, {
		message_id: 2,
		content: "checkin-77-NormalAgent",
	});
	await flushImmediate();
	await flushImmediate();
	const errMsg = sent.at(-1)?.text ?? "";
	assert.ok(!errMsg.includes("INTERNAL_DB_SECRET"), `Raw error leaked in: ${errMsg}`);
	assert.ok(!errMsg.includes("<script>"), `Unescaped error HTML leaked in: ${errMsg}`);

	// 3. /passcode with HTML metacharacters
	cmd.passcode(chat, user, {
		message_id: 3,
		content: xssPasscode,
	});
	await flushImmediate();
	await flushImmediate();
	const passcodeMsg = sent.at(-1)?.text ?? "";
	assert.ok(passcodeMsg.includes("CODE&lt;1&gt;&amp;&quot;2&quot;"), `Expected escaped passcode, got: ${passcodeMsg}`);
	assert.ok(!passcodeMsg.includes("<1>"), `Unescaped passcode angle brackets found in: ${passcodeMsg}`);

	// 4. /new with HTML metacharacters in event title & timezone
	await cmd.new(chat, user, {
		message_id: 4,
		content: "https://fevgames.net/ifs/event/?e=77",
	});
	await flushImmediate();
	await flushImmediate();
	const newMsg = sent.at(-1)?.text ?? "";
	assert.ok(newMsg.includes("IFS &lt;b onclick=&quot;x&quot;&gt;Title&lt;/b&gt; &amp; Co"), `Expected escaped title, got: ${newMsg}`);
	assert.ok(newMsg.includes("UTC&lt;+8&gt;&amp;&quot;HK&quot;"), `Expected escaped timezone, got: ${newMsg}`);
	assert.ok(!newMsg.includes('<b onclick="x">'), `Unescaped title HTML found in: ${newMsg}`);
});

test("F-036 regression: empty/whitespace usernames never match leader events, trailing-slash t.me/ yields null, and callback_query guards missing cb.message", async (t) => {
	const originalFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	// 1. retrieveEventData with trailing-slash t.me/ links yields null usernames (never "")
	const { retrieveEventData } = await import("../server/events/handle.ts");
	const htmlWithTrailingSlash = `
		<div id="listing">
			<h2>Slash Leader Event</h2>
			<span class="info">document.write(jQuery.format.prettyDate('2026-12-05T14:00:00Z'));</span>
			<div class="portalDetails">
				<span>0</span><span>1</span><span>UTC +8</span>
				<span>3</span><span>1:00 PM</span>
				<span>5</span><span>2:00 PM</span>
				<span>7</span><span>3:00 PM</span>
				<span>9</span><span>3:30 PM</span>
				<span>11</span><span>4:00 PM</span>
				<span>12</span><span>5:00 PM</span>
			</div>
			<table>
				<tr><td class="h3">Leaders</td></tr>
				<tr>
					<td>
						<a class="enl" href="https://t.me/">EnlBlank</a>
						<a class="res" href="https://t.me/">ResBlank</a>
					</td>
				</tr>
			</table>
		</div>
	`;
	globalThis.fetch = async () => new Response(htmlWithTrailingSlash, { status: 200, headers: { "content-type": "text/html" } });
	const parsed = await retrieveEventData(42);
	assert.equal(parsed.leaderEnl.username, null, "Expected trailing-slash t.me/ ENL leader username to be null");
	assert.equal(parsed.leaderRes.username, null, "Expected trailing-slash t.me/ RES leader username to be null");

	// 2. EventApp.getLeaderEvents rejects empty / whitespace usernames even when event leader username is ""
	const { default: EventApp } = await import("../server/events/index.ts");
	const server = Fastify({ logger: false });
	t.after(async () => {
		await server.close();
	});
	const appInstances: AppInstances = {
		server,
		onclose: [],
		google: {
			async getServiceAccountToken() {
				return "tok";
			},
			clearCachedToken() {},
		},
		i18n: new I18n(),
	};
	const eventApp = new EventApp(appInstances);
	appInstances.events = eventApp;
	await eventApp.initSync();
	const now = Date.now();
	eventApp.createNewEvent({
		eventID: 901,
		details: {
			eventDateTime: new Date(now),
			title: "Blank Leader Event",
			timezone: "UTC+8",
			passcodeStartTime: new Date(now - 60_000),
			mediaEndTime: new Date(now + 60 * 60_000),
			restockTime: new Date(now + 60 * 60_000),
			restockEndTime: new Date(now + 90 * 60_000),
			passcodeEndTime: new Date(now + 90 * 60_000),
			leaderEnl: { name: "BlankEnl", username: "", id: null },
			leaderRes: { name: "BlankRes", username: "   ", id: null },
			baseIntel: null,
			baseGoogle: null,
			restockIntel: null,
			restockGoogle: null,
			channel: null,
		},
	});
	assert.deepEqual(eventApp.getLeaderEvents(""), [], "Empty username must never match events");
	assert.deepEqual(eventApp.getLeaderEvents("   "), [], "Whitespace username must never match events");
	eventApp.destroyEvent(901);
	for (const fn of appInstances.onclose) fn();

	// 3. TelegramCommandHandlers.new rejects missing or whitespace-only username without creating event
	const { default: TelegramCommandHandlers } = await import("../server/telegram/handlers/command.ts");
	let createCalled = 0;
	const cmd = new TelegramCommandHandlers({
		...appInstances,
		events: {
			...eventApp,
			createNewEvent: () => {
				createCalled++;
				throw new Error("should not be called");
			},
		},
	} as unknown as ConstructorParameters<typeof TelegramCommandHandlers>[0]);
	assert.equal(
		await cmd.new(
			{ id: 100, type: "private" },
			{ id: 100, username: undefined, language_code: "en" },
			{ message_id: 1, content: "https://fevgames.net/ifs/event/?e=901" }
		),
		false
	);
	assert.equal(
		await cmd.new(
			{ id: 100, type: "private" },
			{ id: 100, username: "   ", language_code: "en" },
			{ message_id: 2, content: "https://fevgames.net/ifs/event/?e=901" }
		),
		false
	);
	assert.equal(createCalled, 0, "command.new must not create events for missing/whitespace usernames");

	// 4. TelegramHandlers.callback_query guards missing cb.message without throwing TypeError
	const handlers = new TelegramHandlers(appInstances);
	const cbResult = await handlers.callback_query({
		type: "callback_query",
		callback_query: {
			id: "cb-no-msg",
			from: { id: 100, is_bot: false, first_name: "InlineUser" },
			data: "stat_901",
		},
	});
	assert.equal(cbResult, false, "callback_query without message must return false cleanly");
});

