import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import GoogleServiceAccountAuth from "../server/helpers/classes/google.ts";
import {
	SheetsApiError,
	appendRows,
	getRange,
	indexToA1,
	resolveTab,
	updateRange,
} from "../server/events/sheets.ts";
import TelegramMethods from "../server/telegram/methods.ts";

const originalFetch = globalThis.fetch;

function generateEphemeralRsaPair(): { publicKeyPem: string; privateKeyPem: string } {
	const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	});
	return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

test("GoogleServiceAccountAuth signs valid RS256 JWT, exchanges/caches token, clears cache, and handles errors", async (t) => {
	const prevSaJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
	t.after(() => {
		globalThis.fetch = originalFetch;
		process.env.GOOGLE_SERVICE_ACCOUNT_JSON = prevSaJson;
	});

	const { publicKeyPem, privateKeyPem } = generateEphemeralRsaPair();
	const clientEmail = "ifs-test@test-project.iam.gserviceaccount.com";

	const auth = new GoogleServiceAccountAuth();

	// Missing env var
	delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
	await assert.rejects(() => auth.getServiceAccountToken(), /GOOGLE_SERVICE_ACCOUNT_JSON is not set/);

	// Malformed JSON in env var
	process.env.GOOGLE_SERVICE_ACCOUNT_JSON = "{not-json";
	await assert.rejects(() => auth.getServiceAccountToken(), SyntaxError);

	// Missing client_email / private_key
	process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: clientEmail });
	await assert.rejects(
		() => auth.getServiceAccountToken(),
		/GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email\/private_key/
	);

	// Valid credentials: verify RS256 JWT signature, OAuth request shape, caching, and clearCachedToken()
	process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
		client_email: clientEmail,
		private_key: privateKeyPem,
	});

	let fetchCount = 0;
	let lastAssertion = "";
	globalThis.fetch = async (input, init) => {
		fetchCount++;
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		assert.equal(url, "https://oauth2.googleapis.com/token");
		assert.equal(init?.method, "POST");
		const headers = init?.headers as Record<string, string> | undefined;
		assert.equal(headers?.["Content-Type"], "application/x-www-form-urlencoded");

		const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ""));
		assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
		lastAssertion = params.get("assertion") ?? "";

		return new Response(JSON.stringify({ access_token: `access-token-${fetchCount}`, expires_in: 3600 }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	// Concurrent calls coalesce into a single OAuth exchange
	const [tok1, tok2] = await Promise.all([auth.getServiceAccountToken(), auth.getServiceAccountToken()]);
	assert.equal(tok1, "access-token-1");
	assert.equal(tok2, "access-token-1");
	assert.equal(fetchCount, 1);

	// Verify the signed JWT cryptographically with the generated RSA public key
	const parts = lastAssertion.split(".");
	assert.equal(parts.length, 3);
	const [jwtHeaderB64 = "", jwtPayloadB64 = "", jwtSigB64 = ""] = parts;
	const jwtHeader = JSON.parse(Buffer.from(jwtHeaderB64, "base64url").toString("utf-8")) as { alg: string; typ: string };
	const jwtPayload = JSON.parse(Buffer.from(jwtPayloadB64, "base64url").toString("utf-8")) as {
		iss: string;
		scope: string;
		aud: string;
		iat: number;
		exp: number;
	};
	assert.deepEqual(jwtHeader, { alg: "RS256", typ: "JWT" });
	assert.equal(jwtPayload.iss, clientEmail);
	assert.equal(jwtPayload.scope, "https://www.googleapis.com/auth/spreadsheets");
	assert.equal(jwtPayload.aud, "https://oauth2.googleapis.com/token");
	assert.equal(jwtPayload.exp - jwtPayload.iat, 3600);

	const signatureOk = crypto.verify(
		"RSA-SHA256",
		Buffer.from(`${jwtHeaderB64}.${jwtPayloadB64}`),
		publicKeyPem,
		Buffer.from(jwtSigB64, "base64url")
	);
	assert.equal(signatureOk, true, "JWT signature must verify against the RSA public key");

	// Subsequent call hits cache
	const tok3 = await auth.getServiceAccountToken();
	assert.equal(tok3, "access-token-1");
	assert.equal(fetchCount, 1);

	// clearCachedToken forces a fresh exchange
	auth.clearCachedToken();
	const tok4 = await auth.getServiceAccountToken();
	assert.equal(tok4, "access-token-2");
	assert.equal(fetchCount, 2);

	// OAuth HTTP 4xx error response
	auth.clearCachedToken();
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), {
			status: 400,
			headers: { "Content-Type": "application/json" },
		});
	await assert.rejects(() => auth.getServiceAccountToken(), /Google OAuth error: Invalid JWT Signature\./);

	// OAuth HTTP 5xx malformed JSON body
	auth.clearCachedToken();
	globalThis.fetch = async () =>
		new Response("<html>502 Bad Gateway</html>", {
			status: 502,
			headers: { "Content-Type": "text/html" },
		});
	await assert.rejects(() => auth.getServiceAccountToken(), SyntaxError);
});

test("Sheets API helper constructs requests with Bearer auth and handles indexToA1, resolveTab, getRange, updateRange, appendRows", async (t) => {
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	assert.equal(indexToA1(0), "A");
	assert.equal(indexToA1(25), "Z");
	assert.equal(indexToA1(26), "AA");
	assert.equal(indexToA1(27), "AB");
	assert.equal(indexToA1(701), "ZZ");
	assert.equal(indexToA1(702), "AAA");

	const calls: Array<{ url: string; method: string; auth: string | undefined; body: unknown }> = [];
	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = (init?.method ?? "GET").toUpperCase();
		const headers = init?.headers as Record<string, string> | undefined;
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ url, method, auth: headers?.Authorization, body });

		if (url.includes("fields=properties.title,sheets.properties")) {
			return new Response(
				JSON.stringify({
					properties: { title: "IFS Workbook" },
					sheets: [{ properties: { sheetId: 0, title: "Data", index: 0 } }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } }
			);
		}
		if (method === "GET") {
			return new Response(JSON.stringify({ values: [["A1", 2], [true]] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};

	const tab = await resolveTab("tok-abc", "sheet/id", 0);
	assert.deepEqual(tab, { title: "Data", index: 0, spreadsheetName: "IFS Workbook" });
	assert.equal(calls[0]?.auth, "Bearer tok-abc");
	assert.ok(calls[0]?.url.includes("sheet%2Fid?fields=properties.title,sheets.properties"));

	const missingTab = await resolveTab("tok-abc", "sheet/id", 999);
	assert.equal(missingTab, null);

	const rows = await getRange("tok-abc", "sid-1", "'Data'!A1:B2");
	assert.deepEqual(rows, [["A1", "2"], ["true"]]);

	await updateRange("tok-abc", "sid-1", "'Data'!A2:B2", [["Agent", 100]]);
	const putCall = calls.find((c) => c.method === "PUT");
	assert.ok(putCall?.url.includes("valueInputOption=RAW"));
	assert.equal(putCall?.auth, "Bearer tok-abc");
	assert.deepEqual(putCall?.body, { range: "'Data'!A2:B2", values: [["Agent", 100]] });

	await appendRows("tok-abc", "sid-1", "Leader's Sheet", [["Row1"]]);
	const postCall = calls.find((c) => c.method === "POST");
	assert.ok(postCall?.url.includes(":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"));
	assert.equal(postCall?.auth, "Bearer tok-abc");
	assert.deepEqual(postCall?.body, { range: "'Leader\\'s Sheet'!A1", values: [["Row1"]] });
});

test("Sheets API propagates SheetsApiError status and sheetsError on 403/404 and retries 429/500", async (t) => {
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	// 403 Permission Denied (no retry)
	let count403 = 0;
	globalThis.fetch = async () => {
		count403++;
		return new Response(
			JSON.stringify({ error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }),
			{ status: 403, headers: { "Content-Type": "application/json" } }
		);
	};
	await assert.rejects(
		() => getRange("tok", "sid", "'Data'!A1"),
		(err: unknown) => {
			assert.ok(err instanceof SheetsApiError);
			assert.equal(err.status, 403);
			assert.deepEqual(err.sheetsError, {
				code: 403,
				message: "The caller does not have permission",
				status: "PERMISSION_DENIED",
			});
			return true;
		}
	);
	assert.equal(count403, 1);

	// 404 Not Found (no retry)
	let count404 = 0;
	globalThis.fetch = async () => {
		count404++;
		return new Response(
			JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }),
			{ status: 404, headers: { "Content-Type": "application/json" } }
		);
	};
	await assert.rejects(
		() => resolveTab("tok", "missing-sid", 0),
		(err: unknown) => {
			assert.ok(err instanceof SheetsApiError);
			assert.equal(err.status, 404);
			assert.deepEqual(err.sheetsError, {
				code: 404,
				message: "Requested entity was not found.",
				status: "NOT_FOUND",
			});
			return true;
		}
	);
	assert.equal(count404, 1);

	// 429 transient failure retries once and succeeds
	let count429Transient = 0;
	globalThis.fetch = async () => {
		count429Transient++;
		if (count429Transient === 1) {
			return new Response(
				JSON.stringify({ error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } }),
				{ status: 429, headers: { "Content-Type": "application/json" } }
			);
		}
		return new Response(JSON.stringify({ values: [["recovered"]] }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
	const recovered = await getRange("tok", "sid", "'Data'!A1");
	assert.deepEqual(recovered, [["recovered"]]);
	assert.equal(count429Transient, 2);

	// Exhausted retries on 429 and 500 propagate SheetsApiError with status + sheetsError (run in parallel)
	globalThis.fetch = async (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("sid-429")) {
			return new Response(
				JSON.stringify({ error: { code: 429, message: "Rate limit exceeded", status: "RESOURCE_EXHAUSTED" } }),
				{ status: 429, headers: { "Content-Type": "application/json" } }
			);
		}
		return new Response(
			JSON.stringify({ error: { code: 500, message: "Internal error encountered.", status: "INTERNAL" } }),
			{ status: 500, headers: { "Content-Type": "application/json" } }
		);
	};

	await Promise.all([
		assert.rejects(
			() => getRange("tok", "sid-429", "'Data'!A1"),
			(err: unknown) => {
				assert.ok(err instanceof SheetsApiError);
				assert.equal(err.status, 429);
				assert.deepEqual(err.sheetsError, {
					code: 429,
					message: "Rate limit exceeded",
					status: "RESOURCE_EXHAUSTED",
				});
				return true;
			}
		),
		assert.rejects(
			() => getRange("tok", "sid-500", "'Data'!A1"),
			(err: unknown) => {
				assert.ok(err instanceof SheetsApiError);
				assert.equal(err.status, 500);
				assert.deepEqual(err.sheetsError, {
					code: 500,
					message: "Internal error encountered.",
					status: "INTERNAL",
				});
				return true;
			}
		),
	]);
});

test("TelegramMethods formats Bot API endpoints/payloads and handles non-OK 4xx responses cleanly", async (t) => {
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	const calls: Array<{ url: string; method: string; body: unknown; isFormData: boolean }> = [];
	let nextResponse: { status: number; payload: Record<string, unknown> } = {
		status: 200,
		payload: { ok: true, result: { message_id: 42 } },
	};

	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = (init?.method ?? "GET").toUpperCase();
		const isFormData = init?.body instanceof FormData;
		const body = isFormData
			? Object.fromEntries((init.body as FormData).entries())
			: typeof init?.body === "string" && init.body.length
				? JSON.parse(init.body)
				: undefined;
		calls.push({ url, method, body, isFormData });
		return new Response(JSON.stringify(nextResponse.payload), {
			status: nextResponse.status,
			headers: { "Content-Type": "application/json" },
		});
	};

	const tg = new TelegramMethods("987654:TEST_BOT_TOKEN");

	// sendMessage
	const sendRes = await tg.sendMessage(12345, "<b>Hello</b>", { protect_content: true });
	assert.deepEqual(sendRes, { ok: true, result: { message_id: 42 } });
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/sendMessage");
	assert.deepEqual(calls.at(-1)?.body, {
		parse_mode: "HTML",
		chat_id: 12345,
		text: "<b>Hello</b>",
		protect_content: true,
	});

	// editMessageText
	await tg.editMessageText(12345, 42, "Updated", { disable_web_page_preview: true });
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/editMessageText");
	assert.deepEqual(calls.at(-1)?.body, {
		parse_mode: "HTML",
		chat_id: 12345,
		message_id: 42,
		text: "Updated",
		disable_web_page_preview: true,
	});

	// deleteMessage
	await tg.deleteMessage(12345, 42);
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/deleteMessage");
	assert.deepEqual(calls.at(-1)?.body, { chat_id: 12345, message_id: 42 });

	// answerCallbackQuery
	await tg.answerCallbackQuery("cb-id-1", "Done!", { show_alert: true });
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/answerCallbackQuery");
	assert.deepEqual(calls.at(-1)?.body, { callback_query_id: "cb-id-1", text: "Done!", show_alert: true });

	// setMessageReaction: single emoji, array of emojis, and empty
	await tg.setMessageReaction(12345, 42, "👍");
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/setMessageReaction");
	assert.deepEqual(calls.at(-1)?.body, {
		chat_id: 12345,
		message_id: 42,
		reaction: [{ type: "emoji", emoji: "👍" }],
	});

	await tg.setMessageReaction(12345, 42, ["👍", "🔥"]);
	assert.deepEqual(calls.at(-1)?.body, {
		chat_id: 12345,
		message_id: 42,
		reaction: [
			{ type: "emoji", emoji: "👍" },
			{ type: "emoji", emoji: "🔥" },
		],
	});

	await tg.setMessageReaction(12345, 42);
	assert.deepEqual(calls.at(-1)?.body, { chat_id: 12345, message_id: 42, reaction: [] });

	// setWebhook
	await tg.setWebhook("https://bot.example.com/telegram", "secret-xyz", ["message", "callback_query"]);
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/setWebhook");
	assert.deepEqual(calls.at(-1)?.body, {
		url: "https://bot.example.com/telegram",
		max_connections: 100,
		drop_pending_updates: false,
		allowed_updates: ["message", "callback_query"],
		secret_token: "secret-xyz",
	});

	// sendPhotoFile uses multipart FormData
	await tg.sendPhotoFile(12345, Buffer.from([1, 2, 3]), "qr.png", { caption: "QR", reply_markup: { inline_keyboard: [] } });
	assert.equal(calls.at(-1)?.url, "https://api.telegram.org/bot987654:TEST_BOT_TOKEN/sendPhoto");
	assert.equal(calls.at(-1)?.isFormData, true);

	// Non-OK 400 error (skipped description & general error) returns { ok: false, description } without throwing
	nextResponse = { status: 400, payload: { ok: false, description: "Bad Request: message to edit not found" } };
	const skippedErr = await tg.editMessageText(12345, 999, "Nope");
	assert.deepEqual(skippedErr, { ok: false, description: "Bad Request: message to edit not found" });

	nextResponse = { status: 403, payload: { ok: false, description: "Forbidden: bot was blocked by the user" } };
	const generalErr = await tg.sendMessage(12345, "Hi");
	assert.deepEqual(generalErr, { ok: false, description: "Forbidden: bot was blocked by the user" });
});

test("F-018 regression: package.json does not depend on cheerio and retrieveEventData enforces timeout, ok status, 512 KiB cap, and JSDOM parsing", async (t) => {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const pkgJson = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	assert.equal(pkgJson.dependencies?.cheerio, undefined, "package.json dependencies must not include cheerio");
	assert.equal(pkgJson.devDependencies?.cheerio, undefined, "package.json devDependencies must not include cheerio");

	const { retrieveEventData } = await import("../server/events/handle.ts");
	assert.equal(typeof retrieveEventData, "function", "Expected retrieveEventData export for bounded HTML fetch");

	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	// 1. Non-2xx status (502) rejects cleanly and passes AbortSignal
	let capturedSignal: AbortSignal | null | undefined;
	globalThis.fetch = async (_input, init) => {
		capturedSignal = init?.signal;
		return new Response("<html>Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" });
	};
	await assert.rejects(() => retrieveEventData(12345), /502/);
	assert.ok(capturedSignal instanceof AbortSignal, "Expected AbortSignal to be passed to fetch");

	// 2. Oversized Content-Length header (>512 KiB) rejects cleanly
	const oversizedBytes = 512 * 1024 + 1;
	globalThis.fetch = async () =>
		new Response("tiny", {
			status: 200,
			headers: { "content-length": String(oversizedBytes) },
		});
	await assert.rejects(() => retrieveEventData(12345), /size|limit|512|large/i);

	// 3. Oversized streamed body without Content-Length (>512 KiB) rejects cleanly
	globalThis.fetch = async () => {
		const chunk = new Uint8Array(64 * 1024);
		let sent = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent >= oversizedBytes + chunk.byteLength) {
					controller.close();
					return;
				}
				sent += chunk.byteLength;
				controller.enqueue(chunk);
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
	};
	await assert.rejects(() => retrieveEventData(12345), /size|limit|512|large/i);

	// 4. Valid HTML parses identically via JSDOM
	const sampleHtml = `
		<div id="listing">
			<h2>IFS Hong Kong Test</h2>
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
						<a class="enl" href="https://t.me/EnlLead">EnlLeader</a>
						<a class="res" href="https://t.me/ResLead">ResLeader</a>
					</td>
				</tr>
			</table>
			<a target="_blank" href="https://intel.example/base">Base Intel</a>
			<a target="_blank" href="https://maps.example/base">Base Google</a>
			<a target="_blank" href="https://intel.example/restock">Restock Intel</a>
			<a target="_blank" href="https://maps.example/restock">Restock Google</a>
			<a target="_blank" href="https://t.me/ifs_channel">Channel</a>
		</div>
	`;
	globalThis.fetch = async () => new Response(sampleHtml, { status: 200, headers: { "content-type": "text/html" } });
	const parsed = await retrieveEventData(999);
	assert.equal(parsed.title, "IFS Hong Kong Test");
	assert.equal(parsed.timezone, "UTC+8");
	assert.deepEqual(parsed.leaderEnl, { name: "EnlLeader", username: "enllead", id: null });
	assert.deepEqual(parsed.leaderRes, { name: "ResLeader", username: "reslead", id: null });
	assert.equal(parsed.baseIntel, "https://intel.example/base");
	assert.equal(parsed.baseGoogle, "https://maps.example/base");
	assert.equal(parsed.restockIntel, "https://intel.example/restock");
	assert.equal(parsed.restockGoogle, "https://maps.example/restock");
	assert.equal(parsed.channel, "https://t.me/ifs_channel");
	assert.ok(parsed.eventDateTime instanceof Date);
	assert.ok(parsed.passcodeStartTime instanceof Date);
	assert.ok(parsed.mediaEndTime instanceof Date);
	assert.ok(parsed.restockTime instanceof Date);
	assert.ok(parsed.restockEndTime instanceof Date);
	assert.ok(parsed.passcodeEndTime instanceof Date);
});

