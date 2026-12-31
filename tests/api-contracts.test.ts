import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import HTTPApps from "../server/http/index.ts";
import TelegramApp from "../server/telegram/index.ts";
import EventHandlers from "../server/events/handle.ts";
import I18n from "../server/i18n/index.ts";
import type {
	AppInstances,
	EventDetails,
	EventHandlerLike,
	EventUserStatus,
	HTTPAppInstances,
	SubmitStatResult,
	UserInfo,
} from "../server/types.ts";

process.env.TG_BOT_TOKEN ||= "test-bot-token-for-api-contracts";

function makeDetails(overrides: Partial<EventDetails> = {}): EventDetails {
	const now = Date.now();
	return {
		eventDateTime: new Date(now),
		title: "IFS HK API Contract Test",
		timezone: "UTC+8",
		passcodeStartTime: new Date(now - 30 * 60 * 1000),
		mediaEndTime: new Date(now + 30 * 60 * 1000),
		restockTime: new Date(now + 30 * 60 * 1000),
		restockEndTime: new Date(now + 60 * 60 * 1000),
		passcodeEndTime: new Date(now + 60 * 60 * 1000),
		leaderEnl: { name: "EnlLead", username: "enllead", id: 100 },
		leaderRes: { name: "ResLead", username: "reslead", id: 200 },
		baseIntel: "https://intel.ingress.com/base",
		baseGoogle: "https://maps.google.com/base",
		restockIntel: null,
		restockGoogle: null,
		channel: "https://t.me/ifshk",
		...overrides,
	};
}

function createMockEvent(
	id: number,
	handlers: {
		onSubmit?: (stat: string, user: UserInfo) => Promise<SubmitStatResult>;
		onStatus?: (userId: number | string) => Promise<EventUserStatus>;
	} = {}
): EventHandlerLike {
	const details = makeDetails();
	return {
		id,
		isTest: false,
		sheetID: `sheet-${id}`,
		details,
		passcode: undefined,
		async initSync() {
			return true;
		},
		setLeaderID() {},
		async setSheet() {
			return { ok: true, sid: `sheet-${id}`, subStat: "Distance Walked" };
		},
		async submit(stat, user_info) {
			if (handlers.onSubmit) return handlers.onSubmit(stat, user_info);
			return { agentName: "ContractAgent", agentFaction: "Enlightened" };
		},
		async markParticipated() {
			return true;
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
			return "data:image/png;base64,ZmFrZQ==";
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
		async getUserStatus(userId) {
			if (handlers.onStatus) return handlers.onStatus(userId);
			return {
				agentName: "ContractAgent",
				agentFaction: "Enlightened",
				checkedIn: true,
				qualifies: true,
				apGained: 15000,
				passcode: "PASS-2026",
			};
		},
		exportSaveData() {
			return {
				sheetID: `sheet-${id}`,
				eventID: id,
				subStat: "Distance Walked",
				isTest: false,
				details,
				users: {},
				qrcodes: {},
				passcode: undefined,
				sentPasscode: {},
				messages: {},
			};
		},
	};
}

test("GET /api/bot and GET /api/events return expected status codes, JSON shapes, CORS headers, and 500 error handling", async (t) => {
	const server = Fastify({ logger: false });
	t.after(async () => {
		await server.close();
	});

	let shouldThrow = false;
	const evt = createMockEvent(101);
	const instances: HTTPAppInstances = {
		server,
		i18n: new I18n(),
		telegram: { BOT_USERNAME: "HKIFSContractBot" },
		events: {
			getCurrentEvent: () => {
				if (shouldThrow) throw new Error("events_store_unavailable");
				return [evt];
			},
			getEvent: (id) => (String(id) === "101" ? evt : null),
		},
	};
	instances.http = new HTTPApps(instances);

	// GET /api/bot
	const botRes = await server.inject({ method: "GET", url: "/api/bot" });
	assert.equal(botRes.statusCode, 200);
	assert.equal(botRes.headers["access-control-allow-credentials"], "true");
	assert.deepEqual(botRes.json(), { ok: true, username: "HKIFSContractBot" });

	// GET /api/events
	const eventsRes = await server.inject({ method: "GET", url: "/api/events" });
	assert.equal(eventsRes.statusCode, 200);
	const eventsBody = eventsRes.json() as { ok: boolean; events: Array<{ id: number; title: string; timezone: string }> };
	assert.equal(eventsBody.ok, true);
	assert.equal(eventsBody.events.length, 1);
	assert.equal(eventsBody.events[0]?.id, 101);
	assert.equal(eventsBody.events[0]?.title, "IFS HK API Contract Test");
	assert.equal(eventsBody.events[0]?.timezone, "UTC+8");

	// GET /api/events error path -> 500
	shouldThrow = true;
	const errRes = await server.inject({ method: "GET", url: "/api/events" });
	assert.equal(errRes.statusCode, 500);
	assert.deepEqual(errRes.json(), { ok: false, error: "events_store_unavailable" });

	// Unregistered QR HTTP route returns 404 (QR is generated via EventHandlers.getCheckinQrDataUrl)
	const qrRes = await server.inject({ method: "GET", url: "/api/events/101/qr" });
	assert.equal(qrRes.statusCode, 404);
});

test("EventHandlers.getCheckinQrDataUrl produces a valid PNG data URL", async (t) => {
	const prevBotUsername = process.env.TG_BOT_USERNAME;
	process.env.TG_BOT_USERNAME = "HKIFSContractBot";
	const server = Fastify({ logger: false });
	t.after(async () => {
		process.env.TG_BOT_USERNAME = prevBotUsername;
		await server.close();
	});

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
	};
	const evt = new EventHandlers(instances, { eventID: 101, details: makeDetails() });
	await evt.initSync();

	const dataUrl = await evt.getCheckinQrDataUrl("ContractAgent", "Enlightened");
	assert.ok(dataUrl.startsWith("data:image/png;base64,"), "Expected PNG data URL");
	const pngBytes = Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
	// PNG magic header: 89 50 4E 47 0D 0A 1A 0A
	assert.deepEqual(pngBytes.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
});

test("POST /api/events/:id/submit and GET /api/events/:id/status contracts: 200/400/401/404, cookie issuance & reuse, OPTIONS", async (t) => {
	const server = Fastify({ logger: false });
	t.after(async () => {
		await server.close();
	});

	const recordedSubmits: Array<{ stat: string; user: UserInfo }> = [];
	const statusById = new Map<string, EventUserStatus>();

	const evt = createMockEvent(7, {
		async onSubmit(stat, user) {
			recordedSubmits.push({ stat, user });
			if (stat === "BAD_STAT") return "Parse failed: Invalid";
			if (stat === "INTERNAL_FAIL") return undefined;
			if (statusById.has(String(user.id))) {
				statusById.set(String(user.id), {
					agentName: "WebAgent",
					agentFaction: "Resistance",
					checkedIn: true,
					qualifies: true,
					apGained: 12000,
					passcode: "RESTOCK-777",
				});
				return { level: "+0", ap: "+12000 ✅ " };
			}
			statusById.set(String(user.id), {
				agentName: "WebAgent",
				agentFaction: "Resistance",
				checkedIn: false,
				qualifies: false,
				apGained: null,
			});
			return { agentName: "WebAgent", agentFaction: "Resistance" };
		},
		async onStatus(userId) {
			return (
				statusById.get(String(userId)) ?? {
					agentName: null,
					agentFaction: null,
					checkedIn: false,
					qualifies: false,
					apGained: null,
				}
			);
		},
	});

	const instances: HTTPAppInstances = {
		server,
		i18n: new I18n(),
		telegram: { BOT_USERNAME: "HKIFSContractBot" },
		events: {
			getCurrentEvent: () => [evt],
			getEvent: (id) => (String(id) === "7" ? evt : null),
		},
	};
	instances.http = new HTTPApps(instances);

	// OPTIONS preflight -> 204 + CORS headers
	const optRes = await server.inject({ method: "OPTIONS", url: "/api/events/7/submit" });
	assert.equal(optRes.statusCode, 204);
	assert.equal(optRes.headers["access-control-allow-methods"], "POST, OPTIONS");

	// Invalid event ID -> 404 on both status and submit
	const status404 = await server.inject({ method: "GET", url: "/api/events/999/status" });
	assert.equal(status404.statusCode, 404);
	assert.deepEqual(status404.json(), { ok: false, error: "event_not_found" });

	const submit404 = await server.inject({
		method: "POST",
		url: "/api/events/999/submit",
		payload: { stat: "anything" },
	});
	assert.equal(submit404.statusCode, 404);
	assert.deepEqual(submit404.json(), { ok: false, error: "event_not_found" });

	// Missing / malformed bodies -> 400 stat_required
	for (const payload of [undefined, {}, { stat: "" }, { stat: "   " }, { stat: 12345 }]) {
		const badBodyRes = await server.inject({
			method: "POST",
			url: "/api/events/7/submit",
			headers: { "content-type": "application/json" },
			payload: payload !== undefined ? JSON.stringify(payload) : "{}",
		});
		assert.equal(badBodyRes.statusCode, 400);
		assert.deepEqual(badBodyRes.json(), { ok: false, error: "stat_required" });
	}

	// GET status without cookie or with invalid cookie -> 401
	const unauthStatus = await server.inject({ method: "GET", url: "/api/events/7/status" });
	assert.equal(unauthStatus.statusCode, 401);
	assert.deepEqual(unauthStatus.json(), { ok: false, error: "unauthorized" });

	const badCookieStatus = await server.inject({
		method: "GET",
		url: "/api/events/7/status",
		headers: { cookie: "ifs_token=not.a.validjwt" },
	});
	assert.equal(badCookieStatus.statusCode, 401);
	assert.deepEqual(badCookieStatus.json(), { ok: false, error: "unauthorized" });

	// POST submit with invalid cookie -> 401
	const badCookieSubmit = await server.inject({
		method: "POST",
		url: "/api/events/7/submit",
		headers: { cookie: "ifs_token=tampered.token.sig" },
		payload: { stat: "valid-looking-stat" },
	});
	assert.equal(badCookieSubmit.statusCode, 401);
	assert.deepEqual(badCookieSubmit.json(), { ok: false, error: "unauthorized" });

	// Failed domain submit (returns string) -> 400, no Set-Cookie
	const domainFailRes = await server.inject({
		method: "POST",
		url: "/api/events/7/submit",
		payload: { stat: "BAD_STAT" },
	});
	assert.equal(domainFailRes.statusCode, 400);
	assert.deepEqual(domainFailRes.json(), { ok: false, error: "Parse failed: Invalid" });
	assert.equal(domainFailRes.headers["set-cookie"], undefined);

	// Failed internal submit (returns undefined) -> 400 localized fallback, no Set-Cookie
	const internalFailRes = await server.inject({
		method: "POST",
		url: "/api/events/7/submit",
		headers: { "accept-language": "en-US,en;q=0.9" },
		payload: { stat: "INTERNAL_FAIL" },
	});
	assert.equal(internalFailRes.statusCode, 400);
	const internalFailJson = internalFailRes.json() as { ok: boolean; error: string };
	assert.equal(internalFailJson.ok, false);
	assert.ok(internalFailJson.error.length > 0);
	assert.equal(internalFailRes.headers["set-cookie"], undefined);

	// 1st valid submit without cookie -> 200 + Set-Cookie issued
	const firstSubmit = await server.inject({
		method: "POST",
		url: "/api/events/7/submit",
		headers: { "accept-language": "zh-HK,zh;q=0.9,en;q=0.8" },
		payload: { stat: "FIRST_STAT" },
	});
	assert.equal(firstSubmit.statusCode, 200);
	assert.deepEqual(firstSubmit.json(), {
		ok: true,
		result: { agentName: "WebAgent", agentFaction: "Resistance" },
	});
	const rawSetCookie = String(firstSubmit.headers["set-cookie"] ?? "");
	assert.match(rawSetCookie, /^ifs_token=/);
	assert.match(rawSetCookie, /HttpOnly/);
	assert.match(rawSetCookie, /Secure/);
	assert.match(rawSetCookie, /SameSite=Lax/);
	const cookiePair = rawSetCookie.split(";")[0] ?? "";

	// GET status with issued cookie -> 200
	const statusAfterFirst = await server.inject({
		method: "GET",
		url: "/api/events/7/status",
		headers: { cookie: cookiePair },
	});
	assert.equal(statusAfterFirst.statusCode, 200);
	assert.deepEqual(statusAfterFirst.json(), {
		ok: true,
		agentName: "WebAgent",
		agentFaction: "Resistance",
		checkedIn: false,
		qualifies: false,
		apGained: null,
	});

	// 2nd valid submit with cookie -> reuses exact same user ID, emits NO Set-Cookie
	const secondSubmit = await server.inject({
		method: "POST",
		url: "/api/events/7/submit",
		headers: { cookie: cookiePair },
		payload: { stat: "SECOND_STAT" },
	});
	assert.equal(secondSubmit.statusCode, 200);
	assert.deepEqual(secondSubmit.json(), {
		ok: true,
		result: { level: "+0", ap: "+12000 ✅ " },
	});
	assert.equal(secondSubmit.headers["set-cookie"], undefined);

	const validRecords = recordedSubmits.filter((r) => r.stat === "FIRST_STAT" || r.stat === "SECOND_STAT");
	assert.equal(validRecords.length, 2);
	assert.equal(validRecords[0]?.user.id, validRecords[1]?.user.id);
	assert.equal(validRecords[0]?.user.language_code, "zh-HK");
	assert.equal(validRecords[1]?.user.language_code, "zh-HK");
});

test("TelegramApp webhook endpoint POST /telegram enforces secret token and dispatches updates", async (t) => {
	const originalFetch = globalThis.fetch;
	const prevBotUsername = process.env.TG_BOT_USERNAME;
	const prevBotUserId = process.env.TG_BOT_USERID;
	const server = Fastify({ logger: false });

	let capturedSecretToken = "";
	const tgApiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

	globalThis.fetch = async (input, init) => {
		const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const methodName = urlStr.split("/").pop() ?? "";
		const parsedBody: Record<string, unknown> =
			typeof init?.body === "string" && init.body.length ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		tgApiCalls.push({ method: methodName, body: parsedBody });

		if (methodName === "getMe") {
			return new Response(
				JSON.stringify({ ok: true, result: { id: 555000, username: "WebhookTestBot", first_name: "IFS Test" } }),
				{ status: 200, headers: { "Content-Type": "application/json" } }
			);
		}
		if (methodName === "setWebhook") {
			capturedSecretToken = String(parsedBody.secret_token ?? "");
			return new Response(JSON.stringify({ ok: true, description: "Webhook was set" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ ok: true, result: true }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	t.after(async () => {
		globalThis.fetch = originalFetch;
		process.env.TG_BOT_USERNAME = prevBotUsername;
		process.env.TG_BOT_USERID = prevBotUserId;
		await server.close();
	});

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
			createNewEvent: () => {
				throw new Error("not used");
			},
			noteLeaderSight: () => {},
			getLeaderEvents: () => [],
			getCurrentEvent: () => [],
			getEvent: () => null,
			destroyEvent: () => {},
			scheduleSave: () => {},
		},
	};

	const tgApp = new TelegramApp(instances, {
		url: "https://bot.example.com",
		token: "123456:TEST_TOKEN",
		endpoint: "telegram",
		allowed_updates: ["message", "callback_query"],
	});
	instances.telegram = tgApp;
	await tgApp.initedSync();

	assert.equal(tgApp.BOT_USERNAME, "WebhookTestBot");
	assert.equal(tgApp.BOT_USERID, 555000);
	assert.equal(capturedSecretToken.length, 32);

	const callbackUpdate = {
		update_id: 1,
		callback_query: {
			id: "cb-99",
			from: { id: 42, username: "alice", language_code: "en" },
			message: {
				message_id: 10,
				chat: { id: 42, type: "private" },
			},
			data: "close",
		},
	};

	// Missing secret token -> 401 empty body (rejected)
	const missingSecretRes = await server.inject({
		method: "POST",
		url: "/telegram",
		payload: callbackUpdate,
	});
	assert.equal(missingSecretRes.statusCode, 401);
	assert.equal(missingSecretRes.body, "");

	// Wrong secret token -> 401 empty body (rejected)
	const wrongSecretRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
		payload: callbackUpdate,
	});
	assert.equal(wrongSecretRes.statusCode, 401);
	assert.equal(wrongSecretRes.body, "");

	// Valid secret token + callback_query("close") -> 200 with answerCallbackQuery response
	const validRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": capturedSecretToken },
		payload: callbackUpdate,
	});
	assert.equal(validRes.statusCode, 200);
	assert.deepEqual(validRes.json(), {
		method: "answerCallbackQuery",
		callback_query_id: "cb-99",
	});

	// Allow setImmediate inside close handler to complete before restoring fetch
	await new Promise((r) => setImmediate(r));
	assert.ok(tgApiCalls.some((c) => c.method === "deleteMessages"));

	// Valid secret token + unknown/empty update -> 200 empty body
	const emptyUpdateRes = await server.inject({
		method: "POST",
		url: "/telegram",
		headers: { "x-telegram-bot-api-secret-token": capturedSecretToken },
		payload: { update_id: 2 },
	});
	assert.equal(emptyUpdateRes.statusCode, 200);
	assert.equal(emptyUpdateRes.body, "");
});
