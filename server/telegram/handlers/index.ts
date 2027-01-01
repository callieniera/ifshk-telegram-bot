import TelegramCommandHandlers from "./command.ts";
import TelegramCallbackqueryHandlers from "./callbackquery.ts";
import TelegramMessagesHandlers from "./messages.ts";
import type { AppInstances, UserInfo } from "../../types.ts";
import type TelegramUtils from "../utils.ts";
import type { ClassifiedTelegramUpdate, TelegramCallbackInfo, TelegramChat, TelegramMessageInfo } from "../types.ts";

class RepeatCheck {
	readonly #storage = new Map<number, Map<number, ReturnType<typeof setTimeout>>>();

	isRepeat(chat_id: number, message_id: number): boolean {
		let chatObj = this.#storage.get(chat_id);
		if (!chatObj) {
			chatObj = new Map();
			this.#storage.set(chat_id, chatObj);
		}
		if (chatObj.has(message_id)) return true;
		const timeout = setTimeout(() => {
			chatObj.delete(message_id);
			if (!chatObj.size) this.#storage.delete(chat_id);
		}, 1000);
		chatObj.set(message_id, timeout);
		return false;
	}
}

const repeatcheck = new RepeatCheck();

interface HandlerInstances extends AppInstances {
	telegram?: AppInstances["telegram"] & { utils?: TelegramUtils };
}

class TelegramHandlers {
	readonly #instances: HandlerInstances;
	readonly #commandHandlers: TelegramCommandHandlers;
	readonly #callbackqueryHandlers: TelegramCallbackqueryHandlers;
	readonly #messageHandlers: TelegramMessagesHandlers;
	readonly #allowNoValueCallback: readonly string[] = ["close"];

	constructor(instances: HandlerInstances) {
		this.#instances = instances;
		this.#commandHandlers = new TelegramCommandHandlers(this.#instances);
		this.#callbackqueryHandlers = new TelegramCallbackqueryHandlers(this.#instances);
		this.#messageHandlers = new TelegramMessagesHandlers(this.#instances);
	}

	async command(json: ClassifiedTelegramUpdate): Promise<unknown> {
		const msg = json.message;
		const text = msg?.text;
		const firstEntity = msg?.entities?.[0];
		if (!msg || !text || !firstEntity) return false;

		const fullcommand = text.slice(1, firstEntity.length).toLowerCase();
		const [command = "", toBot] = fullcommand.split("@");
		const botUsername = (process.env.BOT_USERNAME ?? process.env.TG_BOT_USERNAME)?.toLowerCase();
		if (toBot && botUsername && toBot !== botUsername) {
			return false;
		}
		const chat_info: TelegramChat = { ...msg.chat };
		if (msg.is_topic_message) chat_info.message_thread_id = msg.message_thread_id;
		const user_info: UserInfo = msg.from ? { ...msg.from } : { id: msg.chat.id };
		this.#instances.events?.noteLeaderSight(user_info);
		const message_info: TelegramMessageInfo = {
			message_id: msg.message_id,
			content: text.slice(firstEntity.length + 1),
			reply_to_message: msg.reply_to_message,
			entities: msg.entities,
		};
		if (repeatcheck.isRepeat(chat_info.id, message_info.message_id)) return false;

		switch (command) {
			case "start":
				return this.#commandHandlers.start(chat_info, user_info, message_info);
			case "new":
				return await this.#commandHandlers.new(chat_info, user_info, message_info);
			case "test":
				return await this.#commandHandlers.test(chat_info, user_info, message_info);
			case "passcode":
				return this.#commandHandlers.passcode(chat_info, user_info, message_info);
			default:
				return false;
		}
	}

	async callback_query(json: ClassifiedTelegramUpdate): Promise<unknown> {
		const cb = json.callback_query;
		if (!cb?.data || !cb.message) return false;

		const chat_info: TelegramChat = { ...cb.message.chat };
		if (cb.message.is_topic_message) chat_info.message_thread_id = cb.message.message_thread_id;
		const user_info: UserInfo = { ...cb.from };
		this.#instances.events?.noteLeaderSight(user_info);
		const [command = "", value] = cb.data.split("_");

		if (!value && !this.#allowNoValueCallback.includes(command)) return false;
		const callback_info: TelegramCallbackInfo = {
			id: cb.id,
			message_info: { ...cb.message },
			value,
		};

		let result: unknown;
		switch (command) {
			case "stat":
				result = this.#callbackqueryHandlers.stat(chat_info, user_info, callback_info);
				break;
			case "sheet":
				result = this.#callbackqueryHandlers.sheet(chat_info, user_info, callback_info);
				break;
			case "passcode":
				result = this.#callbackqueryHandlers.passcode(chat_info, user_info, callback_info);
				break;
			case "close":
				result = this.#callbackqueryHandlers.close(chat_info, user_info, callback_info);
				break;
			default:
				result = undefined;
				break;
		}
		if (result === false) {
			return {
				method: "answerCallbackQuery",
				callback_query_id: cb.id,
			};
		} else if (result === null) {
			return false;
		}
		return result;
	}

	async message(json: ClassifiedTelegramUpdate): Promise<unknown> {
		const msg = json.message;
		if (!msg || typeof msg.text !== "string") return false;

		const chat_info: TelegramChat = { ...msg.chat };
		if (msg.is_topic_message) chat_info.message_thread_id = msg.message_thread_id;
		const user_info: UserInfo = msg.from ? { ...msg.from } : { id: msg.chat.id };
		this.#instances.events?.noteLeaderSight(user_info);
		const message_info: TelegramMessageInfo = {
			message_id: msg.message_id,
			content: msg.text,
			reply_to_message: msg.reply_to_message,
			entities: msg.entities,
		};
		if (repeatcheck.isRepeat(chat_info.id, message_info.message_id)) return false;
		const messageType = this.#instances.telegram?.utils?.chatTextType(message_info.content);
		switch (messageType) {
			case "stat":
				return this.#messageHandlers.stat(chat_info, user_info, message_info);
			case "sheet":
				return this.#messageHandlers.sheet(chat_info, user_info, message_info);
			default:
				return false;
		}
	}

	default(): false {
		return false;
	}
}

export default TelegramHandlers;
