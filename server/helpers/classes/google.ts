import { webcrypto as nodeWebCrypto } from "node:crypto";
import type { GoogleAuthLike, GoogleServiceAccountCredentials } from "../../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isGoogleServiceAccountCredentials(value: unknown): value is GoogleServiceAccountCredentials {
	return (
		isRecord(value) &&
		typeof value.client_email === "string" &&
		value.client_email.length > 0 &&
		typeof value.private_key === "string" &&
		value.private_key.length > 0
	);
}

class GoogleServiceAccountAuth implements GoogleAuthLike {
	#accessToken: string | undefined;
	#accessTokenExpiresAt = 0;
	#accessTokenPromise: Promise<string> | undefined;

	readonly #SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

	async getServiceAccountToken(): Promise<string> {
		const nowMs = Date.now();
		if (this.#accessToken && this.#accessTokenExpiresAt - 60 * 1000 > nowMs) return this.#accessToken;
		if (this.#accessTokenPromise) return await this.#accessTokenPromise;

		this.#accessTokenPromise = (async () => {
			const saJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
			if (!saJson) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set");
			const parsed: unknown = JSON.parse(saJson);
			if (!isGoogleServiceAccountCredentials(parsed)) {
				throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email/private_key");
			}

			const now = Math.floor(Date.now() / 1000);
			const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
			const payload = Buffer.from(
				JSON.stringify({
					iss: parsed.client_email,
					scope: this.#SHEETS_SCOPE,
					aud: "https://oauth2.googleapis.com/token",
					iat: now,
					exp: now + 3600,
				})
			).toString("base64url");
			const signingInput = `${header}.${payload}`;

			const pemBody = parsed.private_key.replace(/-----[^\n]+-----/g, "").replace(/\s+/g, "");
			const keyDer = Buffer.from(pemBody, "base64");
			const subtle = globalThis.crypto?.subtle ?? nodeWebCrypto.subtle;
			const cryptoKey = await subtle.importKey("pkcs8", keyDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
			const signature = await subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, Buffer.from(signingInput));
			const jwt = `${signingInput}.${Buffer.from(signature).toString("base64url")}`;

			const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion: jwt,
				}),
				signal: AbortSignal.timeout(15_000),
			});
			const rawText = await tokenRes.text();
			let tokenJson: unknown;
			try {
				tokenJson = rawText.length ? JSON.parse(rawText) : undefined;
			} catch {
				tokenJson = undefined;
			}
			if (!isRecord(tokenJson) || typeof tokenJson.access_token !== "string" || !tokenJson.access_token.length) {
				const errDesc = isRecord(tokenJson) ? (tokenJson.error_description ?? tokenJson.error) : undefined;
				const detail = errDesc !== undefined ? String(errDesc) : `HTTP ${tokenRes.status}`;
				throw new Error(`Google OAuth error: ${detail}`);
			}

			this.#accessToken = tokenJson.access_token;
			const expiresInSec = Number(tokenJson.expires_in);
			this.#accessTokenExpiresAt = Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600) * 1000;
			return this.#accessToken;
		})();

		try {
			return await this.#accessTokenPromise;
		} finally {
			this.#accessTokenPromise = undefined;
		}
	}

	clearCachedToken(): void {
		this.#accessToken = undefined;
		this.#accessTokenExpiresAt = 0;
		this.#accessTokenPromise = undefined;
	}
}

export default GoogleServiceAccountAuth;
