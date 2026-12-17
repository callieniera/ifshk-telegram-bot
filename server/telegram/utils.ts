import type { AppInstances, UserInfo } from "../types.ts";
import type { ChatTextType, ClassifiedTelegramUpdate, TelegramUpdate } from "./types.ts";

class TelegramUtils {
	readonly #globalAdmin: Set<number | string>;

	constructor(_instances: AppInstances) {
		if (process.env.GLOBAL_ADMIN_IDS) {
			const parsed: unknown = JSON.parse(process.env.GLOBAL_ADMIN_IDS);
			const ids = Array.isArray(parsed)
				? parsed.filter((id): id is number | string => typeof id === "number" || typeof id === "string")
				: [];
			this.#globalAdmin = new Set(ids);
		} else {
			this.#globalAdmin = new Set();
		}
	}

	isGlobalAdmin(user_info: UserInfo): boolean {
		return this.#globalAdmin.has(user_info.id);
	}

	chat_info(json: TelegramUpdate): ClassifiedTelegramUpdate {
		if (json.callback_query) {
			return { ...json, type: "callback_query" };
		}
		if (json.message && json.message.text) {
			if (json.message.entities && json.message.entities[0]?.type === "bot_command") {
				return { ...json, type: "command" };
			}
			return { ...json, type: "message" };
		}
		return { ...json, type: "other" };
	}

	chatTextType(string: string): ChatTextType {
		const raw = String(string);
		const matches = raw.match(/\r?\n/g);
		if (matches && matches.length === 1 && raw.indexOf("Time Span") === 0) return "stat";
		if (raw.includes("docs.google.com/spreadsheets")) return "sheet";
		return "other";
	}
}

export default TelegramUtils;
