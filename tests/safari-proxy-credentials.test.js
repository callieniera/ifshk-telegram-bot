import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify from "fastify";
import HTTPApps from "../http/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const proxyModulePath = path.join(repoRoot, "functions", "api", "[[path]].js");

process.env.TG_BOT_TOKEN ||= "test-bot-token-for-safari-proxy";

async function startUpstreamServer() {
	const server = Fastify({ logger: false });
	const submissions = [];
	const usersById = new Map();

	const evtObj = {
		id: 1,
		details: { title: "IFS HK Test Event", restockTime: null },
		async submit(stat, user_info) {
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
			return { accepted: true, userId: user_info.id };
		},
		async getUserStatus(userId) {
			return (
				usersById.get(userId) || {
					checkedIn: false,
					qualifies: false,
					agentName: null,
					agentFaction: null,
					apGained: null,
					userId,
				}
			);
		},
	};

	const instances = {
		server,
		telegram: { BOT_USERNAME: "HKFirstSaturdayBot" },
		events: {
			getCurrentEvent: () => [evtObj],
			getEvent: (eventId) => (String(eventId) === "1" ? evtObj : null),
		},
		i18n: {
			t: (_userInfo, key) => key,
		},
	};
	instances.http = new HTTPApps(instances);

	// Extra upstream route to verify proxy header/cookie rewriting even when
	// upstream emits legacy SameSite=None, Domain=, and multiple Set-Cookie headers.
	server.get("/api/test-cookie-rewrite", (request, reply) => {
		reply.headers(instances.http.headers);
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

function getSetCookies(headers) {
	if (typeof headers.getSetCookie === "function") {
		return headers.getSetCookie();
	}
	const single = headers.get("set-cookie");
	return single ? [single] : [];
}

function extractCookiePair(setCookieHeader, name) {
	const firstSegment = setCookieHeader.split(";")[0].trim();
	assert.ok(firstSegment.startsWith(`${name}=`), `Expected cookie ${name}=... in: ${setCookieHeader}`);
	return firstSegment;
}

async function loadFrontendModule(relativePath, { search = "", ifsApiBase = undefined } = {}) {
	const absPath = path.join(repoRoot, relativePath);
	const fetchCalls = [];
	const saved = {
		location: globalThis.location,
		window: globalThis.window,
		document: globalThis.document,
		fetch: globalThis.fetch,
	};

	const mockBody = {
		innerHTML: "",
		classList: { remove() {}, add() {} },
		appendChild() {},
	};
	const mockDocument = {
		body: mockBody,
		visibilityState: "visible",
		addEventListener() {},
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
	const mockFetch = async (url, options = {}) => {
		fetchCalls.push({ url, options });
		if (String(url).endsWith("/api/bot")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, username: "HKFirstSaturdayBot" }) };
		}
		if (String(url).endsWith("/api/events")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, events: [] }) };
		}
		return { ok: false, status: 404, json: async () => ({ ok: false, error: "not_found" }) };
	};

	globalThis.location = mockLocation;
	globalThis.window = mockWindow;
	globalThis.document = mockDocument;
	globalThis.fetch = mockFetch;

	try {
		const cacheBust = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const mod = await import(`${pathToFileURL(absPath).href}?case=${cacheBust}`);
		// Allow async bootstrap() microtasks to settle so fetchCalls is populated.
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { app: mod.default, fetchCalls };
	} finally {
		globalThis.location = saved.location;
		globalThis.window = saved.window;
		globalThis.document = saved.document;
		globalThis.fetch = saved.fetch;
	}
}

test("a) Pages Function proxies /api/* to upstream HTTPApps, rewrites cookies, and strips CORS headers", async () => {
	assert.ok(fs.existsSync(proxyModulePath), `Expected Pages Function to exist at ${proxyModulePath}`);
	const { onRequest } = await import(pathToFileURL(proxyModulePath).href);
	assert.equal(typeof onRequest, "function", "Expected functions/api/[[path]].js to export onRequest");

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
		const eventsJson = await eventsRes.json();
		assert.equal(eventsJson.ok, true);
		assert.equal(eventsJson.events.length, 1);
		assert.equal(eventsJson.events[0].id, 1);

		// Upstream legacy cookie rewriting + header forwarding + Cloudflare header stripping
		const rewriteRes = await onRequest({
			request: new Request("https://ifshk-checkin-helper.pages.dev/api/test-cookie-rewrite?foo=bar", {
				method: "GET",
				headers: {
					Cookie: "ifs_token=abc",
					"Accept-Language": "en-US,en;q=0.9",
					"cf-ray": "12345-HKG",
				},
			}),
			env,
		});
		assert.equal(rewriteRes.status, 200);
		assert.equal(rewriteRes.headers.get("access-control-allow-origin"), null);
		const rewriteBody = await rewriteRes.json();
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
		await server.close();
	}
});

test("b) End-to-end session persistence through Pages Function against real HTTPApps", async () => {
	assert.ok(fs.existsSync(proxyModulePath), `Expected Pages Function to exist at ${proxyModulePath}`);
	const { onRequest } = await import(pathToFileURL(proxyModulePath).href);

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
		const firstData = await firstSubmit.json();
		assert.equal(firstData.ok, true);
		const firstUserId = firstData.result.userId;
		assert.ok(firstUserId, "Expected issued userId");

		const firstCookies = getSetCookies(firstSubmit.headers);
		assert.equal(firstCookies.length, 1, "Expected exactly one Set-Cookie header on first submit");
		const ifsCookieHeader = firstCookies[0];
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
		const statusData = await statusRes.json();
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
		const secondData = await secondSubmit.json();
		assert.equal(secondData.ok, true);
		assert.equal(secondData.result.userId, firstUserId);
		assert.equal(getSetCookies(secondSubmit.headers).length, 0, "Expected no Set-Cookie on subsequent submit with valid cookie");

		assert.equal(submissions.length, 2);
		assert.equal(submissions[0].user_info.id, firstUserId);
		assert.equal(submissions[1].user_info.id, firstUserId);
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
		assert.ok(fs.existsSync(proxyModulePath), `Expected Pages Function to exist at ${proxyModulePath}`);
		const { onRequest } = await import(pathToFileURL(proxyModulePath).href);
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

test("d) src/app.full.js and src/app.min.js default API_BASE to '' while preserving ?apiBase and window.IFS_API_BASE overrides", async () => {
	for (const relPath of ["src/app.full.js", "src/app.min.js"]) {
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

		// Query string override ?apiBase=https://...
		const queryRun = await loadFrontendModule(relPath, {
			search: "?apiBase=https://custom.example.com/prefix///",
		});
		assert.equal(queryRun.app.api.API_BASE, "https://custom.example.com/prefix", `${relPath}: expected ?apiBase override`);

		// Global override window.IFS_API_BASE
		const windowRun = await loadFrontendModule(relPath, {
			ifsApiBase: "https://window.example.com/api/",
		});
		assert.equal(windowRun.app.api.API_BASE, "https://window.example.com/api", `${relPath}: expected window.IFS_API_BASE override`);
	}
});
