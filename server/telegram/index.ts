import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { functions } from "../helpers/index.ts";
import TelegramMethods from "./methods.ts";
import TelegramUtils from "./utils.ts";
import TelegramHandlers from "./handlers/index.ts";
import type { AppInstances, TelegramAppLike } from "../types.ts";
import type { TelegramUpdate } from "./types.ts";

export interface TelegramAppOptions {
	url: string;
	token: string;
	endpoint: string;
	allowed_updates?: string[];
}

class TelegramApp implements TelegramAppLike {
	readonly #instances: AppInstances;
	readonly methods: TelegramMethods;
	readonly utils: TelegramUtils;
	handlers: TelegramHandlers | undefined;
	BOT_USERNAME: string | undefined;
	BOT_USERID: number | undefined;

	#inited: Array<(value: boolean) => void> | boolean = [];
	#secret_token: string | undefined;

	constructor(instances: AppInstances, options: TelegramAppOptions) {
		this.#instances = instances;
		this.methods = new TelegramMethods(options.token);
		this.utils = new TelegramUtils(this.#instances);
		void this.#init(options.url, options.endpoint, options.allowed_updates);
	}

	async initedSync(): Promise<boolean> {
		if (typeof this.#inited === "boolean") return this.#inited;
		const waiters = this.#inited;
		return await new Promise<boolean>((resolve) => waiters.push(resolve));
	}

	async #init(url: string, endpoint: string, allowed_updates: string[] = ["message"]): Promise<void> {
		this.handlers = new TelegramHandlers(this.#instances);
		this.#secret_token = functions.rand.token();
		this.#instances.server.post<{ Body: TelegramUpdate }>(`/${endpoint}`, this.#Listener.bind(this));
		await this.methods.deleteWebhook();
		const tg_res = await this.methods.getMe();
		if (!tg_res.ok || !tg_res.result) {
			functions.console("appstart", "Telegram getMe failed:", JSON.stringify(tg_res));
			return;
		}
		this.BOT_USERNAME = tg_res.result.username;
		process.env.TG_BOT_USERNAME = this.BOT_USERNAME;
		this.BOT_USERID = tg_res.result.id;
		process.env.TG_BOT_USERID = String(this.BOT_USERID);
		const setup = await this.methods.setWebhook(`${url}/${endpoint}`, this.#secret_token, allowed_updates);
		if (setup.ok) {
			functions.console("appstart", "Webhook url:");
			functions.console("appstart", "", `${url}/${endpoint}`);
			functions.console("appstart", "Telegram response:", setup.description);
			void this.methods.setMyDefaultAdministratorRights();
			void this.methods.deleteMyAllCommands();
			if (process.env.BOT_NAME_FOR_TEST && tg_res.result.first_name !== process.env.BOT_NAME_FOR_TEST) {
				void this.methods.setMyName(process.env.BOT_NAME_FOR_TEST);
			}
			if (Array.isArray(this.#inited)) {
				for (const fn of this.#inited) fn(true);
			}
			this.#inited = true;
		} else {
			functions.console("appstart", "Telegram:");
			functions.console("appstart", "", JSON.stringify(setup));
		}
	}

	async #Listener(request: FastifyRequest<{ Body: TelegramUpdate }>, reply: FastifyReply): Promise<FastifyReply> {
		const secretHeader = request.headers["x-telegram-bot-api-secret-token"];
		if (!this.#secret_token || typeof secretHeader !== "string") {
			return reply.code(401).send();
		}
		const expectedBuf = Buffer.from(this.#secret_token, "utf8");
		const actualBuf = Buffer.from(secretHeader, "utf8");
		if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
			return reply.code(401).send();
		}
		const json = this.utils.chat_info(request.body ?? {});
		if (!this.handlers) return reply.code(200).send();

		let result: unknown;
		switch (json.type) {
			case "command":
				result = await this.handlers.command(json);
				break;
			case "callback_query":
				result = await this.handlers.callback_query(json);
				break;
			case "message":
				result = await this.handlers.message(json);
				break;
			default:
				return reply.code(200).send();
		}
		if (!result) return reply.code(200).send();
		return reply.code(200).send(result);
	}
}

export default TelegramApp;
