import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { HTTPTokenLike, IssuedHttpToken, VerifiedHttpToken } from "../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

class HTTPToken implements HTTPTokenLike {
	/**
	 * Stateless, HMAC-signed JWT-like identity tokens for non-Telegram (HTTP) users.
	 *
	 * HTTP users have no Telegram `user_info`, so on their first submission we mint a
	 * uuid, wrap it in a signed token, and hand it back. On 2nd+ submits the client
	 * echoes the token; we verify it and reuse the uuid as `user_info.id`, which the
	 * sheet layer already matches against column C.
	 *
	 * Token format: `<base64url(header)>.<base64url(payload)>.<base64url(sig)>`
	 *   header  = { alg: "HS256", typ: "JWT" }
	 *   payload = { sub: <uuid>, iat: <ms>, lang: <language_code> }
	 *   sig     = HMAC-SHA256(key, `${header}.${payload}`) where
	 *             key = SHA-256(process.env.TG_BOT_TOKEN)
	 */

	readonly #HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

	// Cookie name used to carry the identity token to/from the client.
	readonly #COOKIE_NAME = "ifs_token";

	// Derive a stable HMAC key from the bot token (never store the raw token in the token).
	readonly #key = crypto.createHash("sha256").update(String(process.env.TG_BOT_TOKEN)).digest();

	#sign(signingInput: string): string {
		return crypto.createHmac("sha256", this.#key).update(signingInput, "utf-8").digest("base64url");
	}

	// Constant-time comparison that tolerates length mismatches (avoids throwing).
	#safeEqual(a: string, b: string): boolean {
		const ab = Buffer.from(String(a), "base64url");
		const bb = Buffer.from(String(b), "base64url");
		if (ab.length !== bb.length) return false;
		return crypto.timingSafeEqual(ab, bb);
	}

	/**
	 * Issue a token for a brand-new HTTP user.
	 */
	issue(languageCode?: string): IssuedHttpToken {
		const id = crypto.randomUUID();
		const lang = languageCode || "zh-HK";
		const payload = { sub: id, iat: Date.now(), lang };
		const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
		const token = `${this.#HEADER}.${body}.${this.#sign(`${this.#HEADER}.${body}`)}`;
		return { token, id, languageCode: lang };
	}

	/**
	 * Verify a token and return its embedded identity, or null on any failure.
	 */
	verify(token?: string | null): VerifiedHttpToken | null {
		if (typeof token !== "string") return null;
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const [header, body, sig] = parts;
		if (!header || !body || !sig) return null;
		// Guard against a tampered header: only our own header is accepted.
		if (header !== this.#HEADER) return null;
		if (!this.#safeEqual(sig, this.#sign(`${header}.${body}`))) return null;
		let payload: unknown;
		try {
			payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
		} catch {
			return null;
		}
		if (!isRecord(payload) || typeof payload.sub !== "string" || !payload.sub.length) return null;
		if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) return null;
		const ageMs = Date.now() - payload.iat;
		if (ageMs > 21_600_000 || ageMs < -60_000) return null;
		return {
			id: payload.sub,
			languageCode: typeof payload.lang === "string" ? payload.lang : undefined,
		};
	}

	// Read the identity token from a request's `cookie` header (null if absent).
	readCookie(request: Pick<FastifyRequest, "headers"> | null | undefined): string | null {
		const cookieHeader = request?.headers?.cookie;
		if (!cookieHeader) return null;
		for (const part of String(cookieHeader).split(";")) {
			const eq = part.indexOf("=");
			if (eq === -1) continue;
			const name = part.slice(0, eq).trim();
			if (name !== this.#COOKIE_NAME) continue;
			try {
				return decodeURIComponent(part.slice(eq + 1).trim());
			} catch {
				return null;
			}
		}
		return null;
	}

	// Store the token on the reply as an HttpOnly + Secure cookie.
	// SameSite=Lax works for same-origin deployments; switch to "None" only if
	// the API and the client are served cross-origin.
	setCookieHeader(reply: FastifyReply, token: string, { sameSite = "Lax" }: { sameSite?: string } = {}): FastifyReply {
		const flags = ["Path=/", "HttpOnly", "Secure", "Max-Age=21600", sameSite ? `SameSite=${sameSite}` : ""].filter(Boolean).join("; ");
		reply.header("set-cookie", `${this.#COOKIE_NAME}=${encodeURIComponent(String(token))}; ${flags}`);
		return reply;
	}
}

export default HTTPToken;
