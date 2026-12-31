import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import HTTPApps from "../server/http/index.ts";
import type { EventDetails, EventHandlerLike, HTTPAppInstances, UserInfo } from "../server/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const proxyModulePath = path.join(repoRoot, "functions", "api", "[[path]].ts");

process.env.TG_BOT_TOKEN ||= "test-bot-token-for-safari-proxy";

interface SubmissionRecord {
	stat: string;
	user_info: UserInfo;
}

interface StoredStatus {
	checkedIn: boolean;
	qualifies: boolean;
	agentName: string | null;
	agentFaction: string | null;
	apGained: number | null;
	userId: number | string;
	languageCode?: string;
}

interface UpstreamResult {
	server: FastifyInstance;
	address: string;
	submissions: SubmissionRecord[];
	usersById: Map<number | string, StoredStatus>;
	instances: HTTPAppInstances;
}

async function startUpstreamServer(): Promise<UpstreamResult> {
	const server = Fastify({ logger: false });
	const submissions: SubmissionRecord[] = [];
	const usersById = new Map<number | string, StoredStatus>();

	const details = { title: "IFS HK Test Event", restockTime: new Date(0) } as EventDetails;

	const evtObj = {
		id: 1,
		details,
		async submit(stat: string, user_info: UserInfo) {
			submissions.push({ stat, user_info });
			if (stat.includes("FAIL")) {
				return "invalid_stat";
			}
			usersById.set(user_info.id, {
				checkedIn: false,
				qualifies: false,
				agentName: "TestAgent",
				agentFaction: "Enlightened",
				apGained: null,
				userId: user_info.id,
				languageCode: user_info.language_code,
			});
			return { accepted: true, userId: user_info.id } as unknown as { agentName: string; agentFaction: string };
		},
		async getUserStatus(userId: number | string) {
			return (
				usersById.get(userId) ?? {
					checkedIn: false,
					qualifies: false,
					agentName: null,
					agentFaction: null,
					apGained: null,
					userId,
				}
			);
		},
	} as unknown as EventHandlerLike;

	const instances: HTTPAppInstances = {
		server,
		telegram: { BOT_USERNAME: "HKFirstSaturdayBot" },
		events: {
			getCurrentEvent: () => [evtObj],
			getEvent: (eventId: number | string) => (String(eventId) === "1" ? evtObj : null),
		},
		i18n: {
			resolveLocale: () => "en",
			translate: (_locale, key) => key,
			t: (_userInfo, key) => key,
			formatDate: (date) => String(date),
		},
	};
	instances.http = new HTTPApps(instances);

	// Extra upstream route to verify proxy header/cookie rewriting even when
	// upstream emits legacy SameSite=None, Domain=, and multiple Set-Cookie headers.
	server.get("/api/test-cookie-rewrite", (request, reply) => {
		if (instances.http) reply.headers(instances.http.headers);
		reply.header("set-cookie", [
			"ifs_token=legacy123; Path=/; HttpOnly; Secure; Max-Age=21600; Domain=api.akimiyabi.com; SameSite=None",
			"aux_pref=zh-HK; Path=/; Domain=.akimiyabi.com; SameSite=None",
		]);
		return reply.code(200).send({
			ok: true,
			receivedCookie: request.headers.cookie || null,
			receivedLang: request.headers["accept-language"] || null,
			receivedHost: request.headers.host || null,
			receivedCfRay: request.headers["cf-ray"] || null,
		});
	});

	const address = await server.listen({ port: 0, host: "127.0.0.1" });
	return { server, address, submissions, usersById, instances };
}

function getSetCookies(headers: Headers): string[] {
	if (typeof headers.getSetCookie === "function") {
		return headers.getSetCookie();
	}
	const single = headers.get("set-cookie");
	return single ? [single] : [];
}

function extractCookiePair(setCookieHeader: string, name: string): string {
	const firstSegment = (setCookieHeader.split(";")[0] ?? "").trim();
	assert.ok(firstSegment.startsWith(`${name}=`), `Expected cookie ${name}=... in: ${setCookieHeader}`);
	return firstSegment;
}

interface FetchCallRecord {
	url: string;
	options: RequestInit;
}

interface LoadedFrontendModule {
	app: { api: { API_BASE: string } };
	fetchCalls: FetchCallRecord[];
}

async function loadFrontendModule(
	relativePath: string,
	{ search = "", ifsApiBase = undefined }: { search?: string; ifsApiBase?: string } = {}
): Promise<LoadedFrontendModule> {
	const absPath = path.join(repoRoot, relativePath);
	const fetchCalls: FetchCallRecord[] = [];
	const g = globalThis as Record<string, unknown>;
	const saved = {
		location: g.location,
		window: g.window,
		document: g.document,
		fetch: g.fetch,
	};

	const makeElement = () => ({
		className: "",
		id: "",
		textContent: "",
		dataset: {} as Record<string, string>,
		setAttribute() {},
		addEventListener() {},
		append() {},
		appendChild() {},
		replaceChildren() {},
	});
	const mockBody = {
		innerHTML: "",
		classList: { remove() {}, add() {} },
		appendChild() {},
		replaceChildren() {},
	};
	const mockDocument = {
		body: mockBody,
		visibilityState: "visible",
		addEventListener() {},
		createElement: makeElement,
		querySelector() {
			return null;
		},
		querySelectorAll() {
			return [];
		},
	};
	const mockWindow = {
		IFS_API_BASE: ifsApiBase,
		addEventListener() {},
	};
	const mockLocation = { search };
	const mockFetch = async (url: string | URL | Request, options: RequestInit = {}) => {
		const urlStr = String(url);
		fetchCalls.push({ url: urlStr, options });
		if (urlStr.endsWith("/api/bot")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, username: "HKFirstSaturdayBot" }) };
		}
		if (urlStr.endsWith("/api/events")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, events: [] }) };
		}
		return { ok: false, status: 404, json: async () => ({ ok: false, error: "not_found" }) };
	};

	g.location = mockLocation;
	g.window = mockWindow;
	g.document = mockDocument;
	g.fetch = mockFetch;

	try {
		const cacheBust = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const mod = (await import(`${pathToFileURL(absPath).href}?case=${cacheBust}`)) as {
			default: { api: { API_BASE: string } };
		};
		// Allow async bootstrap() microtasks to settle so fetchCalls is populated.
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { app: mod.default, fetchCalls };
	} finally {
		g.location = saved.location;
		g.window = saved.window;
		g.document = saved.document;
		g.fetch = saved.fetch;
	}
}

type ProxyOnRequest = (ctx: { request: Request; env: { API_BASE: string } }) => Promise<Response>;

async function loadProxyOnRequest(): Promise<ProxyOnRequest> {
	assert.ok(fs.existsSync(proxyModulePath), `Expected Pages Function to exist at ${proxyModulePath}`);
	const mod = (await import(pathToFileURL(proxyModulePath).href)) as { onRequest?: ProxyOnRequest };
	assert.equal(typeof mod.onRequest, "function", "Expected functions/api/[[path]].ts to export onRequest");
	if (typeof mod.onRequest !== "function") throw new Error("Expected onRequest export");
	return mod.onRequest;
}

test("a) Pages Function proxies /api/* to upstream HTTPApps, rewrites cookies, and strips CORS headers", async () => {
	const onRequest = await loadProxyOnRequest();

	const { server, address } = await startUpstreamServer();
	try {
		const env = { API_BASE: address };

		// GET /api/bot
		const botRes = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/bot", {
				method: "GET",
				headers: { "Accept-Language": "zh-HK,zh;q=0.9" },
			}),
			env,
		});
		assert.equal(botRes.status, 200);
		assert.equal(botRes.headers.get("access-control-allow-origin"), null);
		assert.equal(botRes.headers.get("access-control-allow-credentials"), null);
		assert.equal(botRes.headers.get("access-control-allow-methods"), null);
		assert.deepEqual(await botRes.json(), { ok: true, username: "HKFirstSaturdayBot" });

		// GET /api/events
		const eventsRes = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/events", { method: "GET" }),
			env,
		});
		assert.equal(eventsRes.status, 200);
		assert.equal(eventsRes.headers.get("access-control-allow-origin"), null);
		const eventsJson = (await eventsRes.json()) as { ok: boolean; events: Array<{ id: number }> };
		assert.equal(eventsJson.ok, true);
		assert.equal(eventsJson.events.length, 1);
		assert.equal(eventsJson.events[0]?.id, 1);

		// Unlisted route must be blocked with 404 by the proxy allowlist
		const unlistedRes = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/test-cookie-rewrite?foo=bar", {
				method: "GET",
			}),
			env,
		});
		assert.equal(unlistedRes.status, 404, "Unlisted proxy route must return 404");

		// Upstream legacy cookie rewriting + header forwarding + Cloudflare header stripping on an allowed route
		const legacyServer = Fastify({ logger: false });
		legacyServer.get("/api/events", (request, reply) => {
			reply.header("Access-Control-Allow-Origin", "https://ifshk-checkin-helper.pages.dev");
			reply.header("set-cookie", [
				"ifs_token=legacy123; Path=/; HttpOnly; Secure; Max-Age=21600; Domain=api.akimiyabi.com; SameSite=None",
				"aux_pref=zh-HK; Path=/; Domain=.akimiyabi.com; SameSite=None",
			]);
			return reply.code(200).send({
				ok: true,
				receivedCookie: request.headers.cookie || null,
				receivedLang: request.headers["accept-language"] || null,
				receivedHost: request.headers.host || null,
				receivedCfRay: request.headers["cf-ray"] || null,
			});
		});
		const legacyAddress = await legacyServer.listen({ port: 0, host: "127.0.0.1" });
		try {
			const rewriteRes = await onRequest({
				request: new Request("https://ifshk-checkin-helper.pages.dev/api/events?foo=bar", {
					method: "GET",
					headers: {
						Cookie: "ifs_token=abc",
						"Accept-Language": "en-US,en;q=0.9",
						"cf-ray": "12345-HKG",
					},
				}),
				env: { API_BASE: legacyAddress },
			});
			assert.equal(rewriteRes.status, 200);
			assert.equal(rewriteRes.headers.get("access-control-allow-origin"), null);
			const rewriteBody = (await rewriteRes.json()) as {
				receivedCookie: string | null;
				receivedLang: string | null;
				receivedCfRay: string | null;
			};
			assert.equal(rewriteBody.receivedCookie, "ifs_token=abc");
			assert.equal(rewriteBody.receivedLang, "en-US,en;q=0.9");
			assert.equal(rewriteBody.receivedCfRay, null);

			const rewrittenCookies = getSetCookies(rewriteRes.headers);
			assert.equal(rewrittenCookies.length, 2, "Expected both Set-Cookie headers to be preserved");
			for (const cookie of rewrittenCookies) {
				assert.match(cookie, /SameSite=Lax/i);
				assert.doesNotMatch(cookie, /SameSite=None/i);
				assert.doesNotMatch(cookie, /Domain=/i);
			}
		} finally {
			await legacyServer.close();
		}
	} finally {
		await server.close();
	}
});

test("b) End-to-end session persistence through Pages Function against real HTTPApps", async () => {
	const onRequest = await loadProxyOnRequest();

	const { server, address, submissions } = await startUpstreamServer();
	try {
		const env = { API_BASE: address };

		// 1st POST /api/events/1/submit (no cookie yet)
		const firstSubmit = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Accept-Language": "zh-HK,zh;q=0.9",
				},
				body: JSON.stringify({ stat: "Agent Name\tAP\nTestAgent\t1000" }),
			}),
			env,
		});
		assert.equal(firstSubmit.status, 200);
		assert.equal(firstSubmit.headers.get("access-control-allow-origin"), null);
		const firstData = (await firstSubmit.json()) as { ok: boolean; result: { userId: string } };
		assert.equal(firstData.ok, true);
		const firstUserId = firstData.result.userId;
		assert.ok(firstUserId, "Expected issued userId");

		const firstCookies = getSetCookies(firstSubmit.headers);
		assert.equal(firstCookies.length, 1, "Expected exactly one Set-Cookie header on first submit");
		const ifsCookieHeader = firstCookies[0];
		assert.ok(ifsCookieHeader, "Expected Set-Cookie header on first submit");
		assert.match(ifsCookieHeader, /^ifs_token=/);
		assert.match(ifsCookieHeader, /HttpOnly/i);
		assert.match(ifsCookieHeader, /Secure/i);
		assert.match(ifsCookieHeader, /SameSite=Lax/i);
		assert.doesNotMatch(ifsCookieHeader, /SameSite=None/i);
		assert.doesNotMatch(ifsCookieHeader, /Domain=/i);

		const cookiePair = extractCookiePair(ifsCookieHeader, "ifs_token");

		// GET /api/events/1/status with cookie
		const statusRes = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/status", {
				method: "GET",
				headers: { Cookie: cookiePair },
			}),
			env,
		});
		assert.equal(statusRes.status, 200);
		assert.equal(statusRes.headers.get("access-control-allow-origin"), null);
		const statusData = (await statusRes.json()) as {
			ok: boolean;
			userId: string;
			agentName: string;
			languageCode: string;
		};
		assert.equal(statusData.ok, true);
		assert.equal(statusData.userId, firstUserId);
		assert.equal(statusData.agentName, "TestAgent");
		assert.equal(statusData.languageCode, "zh-HK");

		// 2nd POST /api/events/1/submit with cookie reuses same user_info.id and mints no new cookie
		const secondSubmit = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookiePair,
				},
				body: JSON.stringify({ stat: "Agent Name\tAP\nTestAgent\t2500" }),
			}),
			env,
		});
		assert.equal(secondSubmit.status, 200);
		const secondData = (await secondSubmit.json()) as { ok: boolean; result: { userId: string } };
		assert.equal(secondData.ok, true);
		assert.equal(secondData.result.userId, firstUserId);
		assert.equal(getSetCookies(secondSubmit.headers).length, 0, "Expected no Set-Cookie on subsequent submit with valid cookie");

		assert.equal(submissions.length, 2);
		assert.equal(submissions[0]?.user_info.id, firstUserId);
		assert.equal(submissions[1]?.user_info.id, firstUserId);
	} finally {
		await server.close();
	}
});

test("c) Failed POST /api/events/1/submit (400) does NOT set Set-Cookie, and default token cookie uses SameSite=Lax", async () => {
	const { server, address } = await startUpstreamServer();
	try {
		// Direct upstream check for failed submit -> 400 and no Set-Cookie
		const failRes = await server.inject({
			method: "POST",
			url: "/api/events/1/submit",
			headers: { "content-type": "application/json" },
			payload: { stat: "FAIL_PAYLOAD" },
		});
		assert.equal(failRes.statusCode, 400);
		assert.equal(failRes.headers["set-cookie"], undefined, "Failed 400 submit must not set Set-Cookie");

		// Direct upstream check that successful submit sets SameSite=Lax by default
		const okRes = await server.inject({
			method: "POST",
			url: "/api/events/1/submit",
			headers: { "content-type": "application/json" },
			payload: { stat: "Agent Name\tAP\nTestAgent\t1000" },
		});
		assert.equal(okRes.statusCode, 200);
		const rawCookie = Array.isArray(okRes.headers["set-cookie"]) ? okRes.headers["set-cookie"][0] : okRes.headers["set-cookie"];
		assert.ok(rawCookie, "Expected Set-Cookie on successful submit");
		assert.match(rawCookie, /SameSite=Lax/i);
		assert.doesNotMatch(rawCookie, /SameSite=None/i);

		// Also verify through the Pages Function
		const onRequest = await loadProxyOnRequest();
		const proxiedFail = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/submit", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ stat: "FAIL_PAYLOAD" }),
			}),
			env: { API_BASE: address },
		});
		assert.equal(proxiedFail.status, 400);
		assert.equal(getSetCookies(proxiedFail.headers).length, 0, "Proxied 400 submit must not set Set-Cookie");
	} finally {
		await server.close();
	}
});

test("d) web/app.ts and src/app.min.js default API_BASE to '', ignore ?apiBase=, and preserve window.IFS_API_BASE", async () => {
	for (const relPath of ["web/app.ts", "src/app.min.js"]) {
		// Default -> "" (same-origin /api/...)
		const defaultRun = await loadFrontendModule(relPath);
		assert.equal(defaultRun.app.api.API_BASE, "", `${relPath}: expected default API_BASE to be ""`);
		assert.ok(
			defaultRun.fetchCalls.some((c) => c.url === "/api/bot"),
			`${relPath}: expected /api/bot same-origin fetch`
		);
		assert.ok(
			defaultRun.fetchCalls.some((c) => c.url === "/api/events" && c.options.credentials === "include"),
			`${relPath}: expected /api/events same-origin fetch with credentials: "include"`
		);

		// Untrusted query string override ?apiBase=https://... must be ignored
		const queryRun = await loadFrontendModule(relPath, {
			search: "?apiBase=https://custom.example.com/prefix///",
		});
		assert.equal(queryRun.app.api.API_BASE, "", `${relPath}: expected untrusted ?apiBase override to be ignored`);

		// Global override window.IFS_API_BASE
		const windowRun = await loadFrontendModule(relPath, {
			ifsApiBase: "https://window.example.com/api/",
		});
		assert.equal(windowRun.app.api.API_BASE, "https://window.example.com/api", `${relPath}: expected window.IFS_API_BASE override`);
	}
});

test("F-015 regression: proxy enforces route/method allowlist, strips forwarding/secret headers, and caps body at 64 KiB", async (t) => {
	const onRequest = await loadProxyOnRequest();
	const origFetch = globalThis.fetch;
	const capturedCalls: Array<{ url: string; headers: Headers }> = [];

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		capturedCalls.push({ url, headers: new Headers(init?.headers) });
		return Response.json({ ok: true });
	}) as typeof fetch;

	t.after(() => {
		globalThis.fetch = origFetch;
	});

	const env = { API_BASE: "https://upstream.example.com/ifshk" };

	// Encoded dot-segment traversal must be rejected before calling fetch
	const traversalRes = await onRequest({
		request: new Request("https://ifshk-checkin-helper.pages.dev/api/%2e%2e/telegram", {
			method: "GET",
		}),
		env,
	});
	assert.ok([400, 404].includes(traversalRes.status), `Expected 400 or 404 for encoded traversal, got ${traversalRes.status}`);
	assert.equal(capturedCalls.length, 0, "Traversal request must not invoke upstream fetch");

	// Disallowed method on allowed path must be rejected before calling fetch
	const deleteRes = await onRequest({
		request: new Request("https://ifshk-checkin-helper.pages.dev/api/events", {
			method: "DELETE",
		}),
		env,
	});
	assert.equal(deleteRes.status, 405, `Expected 405 for DELETE /api/events, got ${deleteRes.status}`);
	assert.equal(capturedCalls.length, 0, "Disallowed method must not invoke upstream fetch");

	// Oversized POST body (> 64 KiB) with content-length must return 413 before calling fetch
	const oversizedBody = "a".repeat(64 * 1024 + 1);
	const oversizedRes = await onRequest({
		request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/submit", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(oversizedBody.length),
			},
			body: oversizedBody,
		}),
		env,
	});
	assert.equal(oversizedRes.status, 413, `Expected 413 for >64 KiB body, got ${oversizedRes.status}`);
	assert.equal(capturedCalls.length, 0, "Oversized body must not invoke upstream fetch");

	// Oversized streamed POST body (> 64 KiB) without content-length must return 413 before calling fetch
	const streamedOversized = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(40 * 1024));
			controller.enqueue(new Uint8Array(30 * 1024));
			controller.close();
		},
	});
	const streamedRes = await onRequest({
		request: new Request("https://ifshk-checkin-helper.pages.dev/api/events/1/submit", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: streamedOversized,
			// @ts-expect-error Node undici requires duplex for ReadableStream request bodies
			duplex: "half",
		}),
		env,
	});
	assert.equal(streamedRes.status, 413, `Expected 413 for >64 KiB streamed body, got ${streamedRes.status}`);
	assert.equal(capturedCalls.length, 0, "Oversized streamed body must not invoke upstream fetch");

	// Allowed request must strip forwarding and Telegram secret headers
	const allowedRes = await onRequest({
		request: new Request("https://ifshk-checkin-helper.pages.dev/api/events", {
			method: "GET",
			headers: {
				"x-forwarded-for": "203.0.113.10",
				"x-real-ip": "203.0.113.10",
				forwarded: "for=203.0.113.10",
				"x-telegram-bot-api-secret-token": "should-be-stripped",
				"Accept-Language": "en",
			},
		}),
		env,
	});
	assert.equal(allowedRes.status, 200);
	assert.equal(capturedCalls.length, 1);
	const forwarded = capturedCalls[0]?.headers;
	assert.ok(forwarded);
	assert.equal(forwarded.get("x-forwarded-for"), null);
	assert.equal(forwarded.get("x-real-ip"), null);
	assert.equal(forwarded.get("forwarded"), null);
	assert.equal(forwarded.get("x-telegram-bot-api-secret-token"), null);
	assert.equal(forwarded.get("accept-language"), "en");
});

