import type { FastifyReply, FastifyRequest } from "fastify";
import type { HTTPAppInstances } from "../types.ts";

interface StatusParams {
	eventId: string;
}

class HTTPGetHandler {
	readonly #instances: HTTPAppInstances;

	constructor(instances: HTTPAppInstances) {
		this.#instances = instances;
		this.#instances.server.get("/api/bot", this.#Bot.bind(this));
		this.#instances.server.get("/api/events", this.#Events.bind(this));
		this.#instances.server.get<{ Params: StatusParams }>("/api/events/:eventId/status", this.#Status.bind(this));
	}

	#Bot(_request: FastifyRequest, reply: FastifyReply): FastifyReply {
		if (this.#instances.http) reply.headers(this.#instances.http.headers);
		return reply.code(200).send({ ok: true, username: this.#instances.telegram?.BOT_USERNAME });
	}

	#Events(_request: FastifyRequest, reply: FastifyReply): FastifyReply {
		try {
			const events = this.#instances.events.getCurrentEvent();
			// Add the numeric event id (from EventHandlers.id) so web clients can target
			// POST /api/events/:eventId/submit. Purely additive to the details payload.
			if (this.#instances.http) reply.headers(this.#instances.http.headers);
			return reply.code(200).send({ ok: true, events: events.map((evt) => ({ ...evt.details, id: evt.id })) });
		} catch (e) {
			console.error(e);
			if (this.#instances.http) reply.headers(this.#instances.http.headers);
			const msg = e instanceof Error && e.message ? e.message : "Internal_Server_Error";
			return reply.code(500).send({ ok: false, error: msg });
		}
	}

	// Return the check-in / requirement status for the identity identified by the
	// bearer token: { checkedIn, qualifies, agentName, agentFaction, apGained }. The
	// web client polls this to detect a scan and to show the requirement result.
	async #Status(request: FastifyRequest<{ Params: StatusParams }>, reply: FastifyReply): Promise<FastifyReply> {
		if (this.#instances.http) reply.headers(this.#instances.http.headers);
		reply.header("Cache-Control", "no-store");
		reply.header("Vary", "Cookie");
		try {
			const { eventId } = request.params;
			const evtObj = this.#instances.events.getEvent(eventId);
			if (!evtObj) return reply.code(404).send({ ok: false, error: "event_not_found" });

			const tokenMgr = this.#instances.http?.token;
			const rawToken = tokenMgr?.readCookie(request) ?? null;
			const verified = rawToken && tokenMgr ? tokenMgr.verify(rawToken) : null;
			if (!verified) return reply.code(401).send({ ok: false, error: "unauthorized" });

			const status = await evtObj.getUserStatus(verified.id);
			return reply.code(200).send({ ok: true, ...status });
		} catch (e) {
			console.error(e);
			return reply.code(500).send({ ok: false, error: "Internal_Server_Error" });
		}
	}
}

export default HTTPGetHandler;
