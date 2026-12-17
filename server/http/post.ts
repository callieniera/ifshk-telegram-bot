import type { FastifyReply, FastifyRequest } from "fastify";
import type { IncomingHttpHeaders } from "node:http";
import type { HTTPAppInstances, UserInfo } from "../types.ts";

interface SubmitParams {
	eventId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

class HTTPPostHandler {
	readonly #instances: HTTPAppInstances;

	constructor(instances: HTTPAppInstances) {
		this.#instances = instances;
		this.#instances.server.post<{ Params: SubmitParams; Body: unknown }>("/api/events/:eventId/submit", this.#Submit.bind(this));
		this.#instances.server.options<{ Params: SubmitParams; Body: unknown }>("/api/events/:eventId/submit", this.#Submit.bind(this));
	}

	async #Submit(request: FastifyRequest<{ Params: SubmitParams; Body: unknown }>, reply: FastifyReply): Promise<FastifyReply> {
		if (this.#instances.http) reply.headers(this.#instances.http.headers);
		if (request.method === "OPTIONS") return reply.code(204).send();
		try {
			const { eventId } = request.params;
			const evtObj = this.#instances.events.getEvent(eventId);
			if (!evtObj) return reply.code(404).send({ ok: false, error: "event_not_found" });

			const i18n = this.#instances.i18n;
			const stat = isRecord(request.body) ? request.body.stat : undefined;
			if (typeof stat !== "string" || !stat.trim().length) return reply.code(400).send({ ok: false, error: "stat_required" });

			const tokenMgr = this.#instances.http?.token;
			if (!tokenMgr) return reply.code(500).send({ ok: false, error: "Internal_Server_Error" });

			// Resolve the submitting identity from the token cookie.
			const rawToken = tokenMgr.readCookie(request);
			let user_info: UserInfo;
			let issuedToken: string | null = null;
			if (rawToken) {
				const verified = tokenMgr.verify(rawToken);
				if (!verified) return reply.code(401).send({ ok: false, error: "unauthorized" });
				user_info = { id: verified.id, language_code: verified.languageCode };
			} else {
				// First submission: no token cookie yet — mint a uuid token for the caller and
				// hand it back as an HttpOnly + Secure cookie only if the submission succeeds.
				const languageCode = this.#firstLanguage(request.headers);
				const issued = tokenMgr.issue(languageCode);
				user_info = { id: issued.id, language_code: issued.languageCode };
				issuedToken = issued.token;
			}

			const res = await evtObj.submit(String(stat), user_info);

			// Success: submit() returns an object.  Failure: it returns a string / undefined.
			if (res && typeof res === "object") {
				if (issuedToken) tokenMgr.setCookieHeader(reply, issuedToken);
				return reply.code(200).send({ ok: true, result: res });
			}

			const error = typeof res === "string" ? res : i18n.t(user_info, "error.submit_internal");
			return reply.code(400).send({ ok: false, error });
		} catch (err) {
			console.error(err);
			const msg = err instanceof Error && err.message ? err.message : "Internal_Server_Error";
			return reply.code(500).send({ ok: false, error: msg });
		}
	}

	// Pull the first Accept-Language tag to seed the new user's language_code.
	#firstLanguage(headers: IncomingHttpHeaders | undefined): string | undefined {
		const raw = headers?.["accept-language"];
		if (!raw) return undefined;
		const first = (String(raw).split(",")[0] ?? "").trim();
		return first || undefined;
	}
}

export default HTTPPostHandler;
