import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import HTTPToken from "../server/http/token.ts";
import I18n from "../server/i18n/index.ts";
import rand from "../server/helpers/functions/rand.ts";
import { parseStatBlock } from "../server/events/handle.ts";

process.env.TG_BOT_TOKEN ||= "test-bot-token-for-core-modules";

test("HTTPToken mints, verifies, rejects tampering/malformed tokens, and formats/parses cookies", () => {
	const tokenMgr = new HTTPToken();
	const issued = tokenMgr.issue("zh-HK");
	assert.ok(issued.id.length > 0);
	assert.equal(issued.languageCode, "zh-HK");
	assert.equal(issued.token.split(".").length, 3);

	const verified = tokenMgr.verify(issued.token);
	assert.deepEqual(verified, { id: issued.id, languageCode: "zh-HK" });

	// Tampered signature
	const [header, body, sig] = issued.token.split(".");
	const tamperedSig = `${header}.${body}.${sig?.startsWith("A") ? "B" : "A"}${sig?.slice(1)}`;
	assert.equal(tokenMgr.verify(tamperedSig), null);

	// Tampered header
	const fakeHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	assert.equal(tokenMgr.verify(`${fakeHeader}.${body}.${sig}`), null);

	// Malformed inputs
	assert.equal(tokenMgr.verify(null), null);
	assert.equal(tokenMgr.verify(""), null);
	assert.equal(tokenMgr.verify("not.a.valid.token"), null);
	assert.equal(tokenMgr.verify("only-one-part"), null);

	// Cookie formatting
	const server = Fastify({ logger: false });
	server.get("/cookie-test", (_req, reply) => {
		tokenMgr.setCookieHeader(reply, issued.token);
		return reply.code(200).send({ ok: true });
	});
	return server.inject({ method: "GET", url: "/cookie-test" }).then(async (res) => {
		try {
			const headerVal = String(res.headers["set-cookie"]);
			assert.match(headerVal, /^ifs_token=/);
			assert.match(headerVal, /Path=\//);
			assert.match(headerVal, /HttpOnly/);
			assert.match(headerVal, /Secure/);
			assert.match(headerVal, /SameSite=Lax/);
			assert.match(headerVal, /Max-Age=21600/);

			const cookiePair = headerVal.split(";")[0] ?? "";
			const parsed = tokenMgr.readCookie({ headers: { cookie: `other=1; ${cookiePair}; third=2` } });
			assert.equal(parsed, issued.token);
			assert.equal(tokenMgr.readCookie({ headers: { cookie: "other=1" } }), null);
			assert.equal(tokenMgr.readCookie({ headers: {} }), null);
		} finally {
			await server.close();
		}
	});
});

test("I18n loads en, zh-CN, zh-HK locales, resolves tags, falls back, and interpolates", () => {
	const i18n = new I18n();
	assert.equal(i18n.resolveLocale("en-US"), "en");
	assert.equal(i18n.resolveLocale("zh-CN"), "zh-CN");
	assert.equal(i18n.resolveLocale("zh-Hans"), "zh-CN");
	assert.equal(i18n.resolveLocale("zh-HK"), "zh-HK");
	assert.equal(i18n.resolveLocale("zh-TW"), "zh-HK");
	assert.equal(i18n.resolveLocale("zh-Hant"), "zh-HK");
	assert.equal(i18n.resolveLocale("zh"), "zh-HK");
	assert.equal(i18n.resolveLocale(undefined), "en");

	const enMissing = i18n.translate("en", "error.event_not_found");
	const zhCnVal = i18n.translate("zh-CN", "error.event_not_found");
	const zhHkVal = i18n.translate("zh-HK", "error.event_not_found");
	assert.notEqual(enMissing, "error.event_not_found");
	assert.notEqual(zhCnVal, "error.event_not_found");
	assert.notEqual(zhHkVal, "error.event_not_found");

	// Interpolation via t()
	const interpolated = i18n.t({ language_code: "en" }, "error.missing_field", { field: "LifetimeAP" });
	assert.ok(interpolated.includes("LifetimeAP"), `Expected interpolated field in: ${interpolated}`);

	// Unknown key returns key itself
	assert.equal(i18n.translate("en", "does.not.exist"), "does.not.exist");
});

test("parseStatBlock parses valid tab-separated Ingress stat blocks and rejects invalid ones", () => {
	const tabInput = [
		"Time Span\tAgent Name\tAgent Faction\tDate (yyyy-mm-dd)\tTime (hh:mm:ss)\tLevel\tLifetime AP\tDistance Walked",
		"ALL TIME\tTestAgent\tEnlightened\t2026-12-01\t14:00:00\t16\t40000000\t1234",
	].join("\n");

	const parsed = parseStatBlock(tabInput);
	assert.equal(parsed.ok, true);
	if (parsed.ok) {
		assert.equal(parsed.values.TimeSpan, "ALLTIME");
		assert.equal(parsed.values.AgentName, "TestAgent");
		assert.equal(parsed.values.AgentFaction, "Enlightened");
		assert.equal(parsed.values.Level, 16);
		assert.equal(parsed.values.LifetimeAP, 40000000);
		assert.equal(parsed.values.DistanceWalked, 1234);
	}

	const wrongSpan = [
		"Time Span\tAgent Name",
		"MONTH\tTestAgent",
	].join("\n");
	const wrongSpanResult = parseStatBlock(wrongSpan);
	assert.equal(wrongSpanResult.ok, false);
	assert.equal(wrongSpanResult.error, "Wrong_Value_Type");

	const singleLine = parseStatBlock("Time Span\tAgent Name");
	assert.equal(singleLine.ok, false);
	assert.equal(singleLine.error, "Invalid");
});

test("rand helpers produce expected lengths and character sets", () => {
	const token = rand.token();
	assert.equal(token.length, 32);
	assert.match(token, /^[0-9a-zA-Z_]{32}$/);

	const hex = rand.str(12);
	assert.equal(hex.length, 12);
	assert.match(hex, /^[0-9a-f]{12}$/);

	const num = rand.int(4);
	assert.equal(typeof num, "number");
	assert.ok(Number.isInteger(num) && num >= 0 && num <= 9999);
});

test("F-017/F-030 regression: CI workflow declares top-level contents: read permission and verify job timeout-minutes", async () => {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const ciYaml = fs.readFileSync(path.resolve(".github/workflows/ci.yml"), "utf8");

	assert.match(ciYaml, /^permissions:\s*\n\s{2}contents:\s*read\b/m, "Expected top-level permissions with contents: read");
	assert.match(
		ciYaml,
		/^ {2}verify:\s*\n(?:(?!^ {2}\w)[\s\S])*?\n\s{4}timeout-minutes:\s*([1-9]\d*)\b/m,
		"Expected finite positive timeout-minutes on jobs.verify"
	);
});

test("F-034/F-044 regression: rand.token() uses CSPRNG and ignores stubbed Math.random", (t) => {
	const originalRandom = Math.random;
	t.after(() => {
		Math.random = originalRandom;
	});
	Math.random = () => 0;

	const t1 = rand.token();
	const t2 = rand.token();
	assert.equal(t1.length, 32);
	assert.equal(t2.length, 32);
	assert.notEqual(t1, "0".repeat(32), "rand.token() must not rely on Math.random()");
	assert.notEqual(t1, t2, "Subsequent rand.token() calls must produce distinct tokens");
});
