import Fastify, { type FastifyInstance } from "fastify";
import dotenv from "dotenv";
dotenv.config({ quiet: true });
import { classes, functions } from "./helpers/index.ts";
import TelegramApp from "./telegram/index.ts";
import EventApp from "./events/index.ts";
import HTTPApps from "./http/index.ts";
import I18n from "./i18n/index.ts";
import type { AppConfig, AppInstances, OnCloseHandler } from "./types.ts";

const { GoogleServiceAccountAuth } = classes;

function requireEnv(key: string): string {
	const value = process.env[key];
	if (!value) throw new ReferenceError(`Missing critical environment variable: ${key}`);
	return value;
}

function loadConfig(): AppConfig {
	const portRaw = requireEnv("PORT");
	const tgBotToken = requireEnv("TG_BOT_TOKEN");
	const url = requireEnv("SERVERURL");
	const googleServiceAccountJson = requireEnv("GOOGLE_SERVICE_ACCOUNT_JSON");
	const port = Number(portRaw);
	if (!Number.isInteger(port) || port <= 0) {
		throw new RangeError(`Invalid PORT environment variable: ${portRaw}`);
	}
	return {
		port,
		url,
		tgBotToken,
		googleServiceAccountJson,
	};
}

class App {
	readonly config: AppConfig;
	readonly server: FastifyInstance;
	readonly #onclosefn: OnCloseHandler[] = [];

	constructor() {
		this.config = loadConfig();
		this.server = Fastify();
		void this.init();

		process.on("SIGINT", () => void this.#onclose());
		process.on("SIGTERM", () => void this.#onclose());
		process.on("SIGQUIT", () => void this.#onclose());
	}

	async init(): Promise<void> {
		const google = new GoogleServiceAccountAuth();
		const i18n = new I18n();
		const instances: AppInstances = {
			server: this.server,
			onclose: this.#onclosefn,
			google,
			i18n,
		};
		instances.onclose.push(() => google.clearCachedToken());

		const events = new EventApp(instances);
		instances.events = events;
		await events.initSync();

		instances.http = new HTTPApps({
			server: this.server,
			i18n,
			events,
			get telegram() {
				return instances.telegram;
			},
			get http() {
				return instances.http;
			},
		});

		const telegram = new TelegramApp(instances, {
			url: this.config.url,
			token: this.config.tgBotToken,
			endpoint: "telegram",
			allowed_updates: ["message", "callback_query"],
		});
		await telegram.initedSync();
		instances.telegram = telegram;

		await this.server.listen({ port: this.config.port, host: "0.0.0.0" });
		functions.console("appstart", "IFS App Listening on Port:", this.config.port);
	}

	async #onclose(): Promise<void> {
		if (this.#onclosefn.length) await Promise.all(this.#onclosefn.map(async (fn) => await fn()));
		functions.console("appstart", "process exit.", "");
		process.exit();
	}
}

export default new App();
