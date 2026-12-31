import type { AppInstances, UserInfo } from "../../types.ts";
import { escapeHtml } from "../methods.ts";
import type { TelegramChat, TelegramInlineKeyboardButton, TelegramMessageInfo, TelegramSendOptions } from "../types.ts";

class TelegramMessagesHandlers {
	readonly #instances: AppInstances;

	constructor(instances: AppInstances) {
		this.#instances = instances;
	}

	stat(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): false {
		if (chat_info.id !== user_info.id) return false;
		const opt: TelegramSendOptions = {
			reply_parameters: {
				message_id: message_info.message_id,
				allow_sending_without_reply: true,
			},
		};
		setImmediate(async () => {
			const i18n = this.#instances.i18n;
			const methods = this.#instances.telegram?.methods;
			const eventsApi = this.#instances.events;
			if (!methods || !eventsApi) return;

			const events = eventsApi.getCurrentEvent();
			if (!events.length) {
				void methods.sendMessage(chat_info.id, i18n.t(user_info, "error.no_event"), opt);
				return;
			} else if (events.length === 1 && events[0]) {
				const evtObj = events[0];
				evtObj.noteMessage(chat_info.id, message_info.message_id);
				const serviceMsg = await methods.sendMessage(chat_info.id, i18n.t(user_info, "success.submitting"), opt);
				if (serviceMsg.result) evtObj.noteMessage(chat_info.id, serviceMsg.result.message_id);
				const submitRes = await evtObj.submit(String(message_info.content), user_info);
				if (!submitRes || typeof submitRes === "string" || typeof submitRes === "boolean") {
					const text = i18n.t(user_info, "error.submit_failed", {
						error: typeof submitRes === "string" ? submitRes : i18n.t(user_info, "error.submit_internal"),
					});
					if (serviceMsg.ok && serviceMsg.result) {
						void methods.editMessageText(chat_info.id, serviceMsg.result.message_id, text);
					} else {
						void methods.sendMessage(chat_info.id, text, opt).then((v) => {
							if (v.ok && v.result) evtObj.noteMessage(chat_info.id, v.result.message_id);
						});
					}
					return;
				}
				if ("agentName" in submitRes && "agentFaction" in submitRes) {
					if (serviceMsg.ok && serviceMsg.result) {
						void methods.deleteMessage(chat_info.id, serviceMsg.result.message_id);
					}
					await evtObj.sendCheckinQRCode(user_info, submitRes, opt);
				} else {
					const submitted = i18n.t(user_info, "success.submitted", { level: submitRes.level, ap: submitRes.ap });
					if (serviceMsg.ok && serviceMsg.result) {
						await methods.editMessageText(chat_info.id, serviceMsg.result.message_id, submitted, opt);
					} else {
						await methods.sendMessage(chat_info.id, submitted, opt).then((v) => {
							if (v.ok && v.result) evtObj.noteMessage(chat_info.id, v.result.message_id);
						});
					}
				}
				return;
			} else {
				const inline_keyboard: TelegramInlineKeyboardButton[][] = [];
				for (const evtObj of events) {
					inline_keyboard.push([{ text: evtObj.details.title, callback_data: `stat_${evtObj.id}` }]);
				}
				inline_keyboard.push([{ text: i18n.t(user_info, "button.cancel"), style: "danger", callback_data: "close" }]);
				opt.reply_markup = { inline_keyboard };
				await methods.sendMessage(chat_info.id, i18n.t(user_info, "prompt.choose_event"), opt);
			}
		});
		return false;
	}

	sheet(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): false {
		if (chat_info.id !== user_info.id) return false;
		const opt: TelegramSendOptions = {
			reply_parameters: {
				message_id: message_info.message_id,
				allow_sending_without_reply: true,
			},
		};
		setImmediate(async () => {
			const i18n = this.#instances.i18n;
			const methods = this.#instances.telegram?.methods;
			const eventsApi = this.#instances.events;
			if (!methods || !eventsApi) return;

			const events = eventsApi.getLeaderEvents(user_info.username ?? "");
			if (!events.length) return;
			else if (events.length === 1 && events[0]) {
				const evtObj = events[0];
				const res = await evtObj.setSheet(message_info.content);
				if (res.ok) {
					eventsApi.scheduleSave();
					void methods.sendMessage(
						chat_info.id,
						i18n.t(user_info, "success.sheet_set", { title: escapeHtml(evtObj.details.title) }),
						opt
					);
				} else {
					const error =
						res.error === "SHEET_ACCESS_DENIED"
							? i18n.t(user_info, "error.sq_access")
							: res.error === "SHEET_NOT_FOUND"
								? i18n.t(user_info, "error.sq_notfound")
								: i18n.t(user_info, "error.sq_generic", {
										error: escapeHtml(res.error || i18n.t(user_info, "error.submit_internal")),
									});
					void methods.sendMessage(chat_info.id, error, opt);
				}
				return;
			} else {
				const inline_keyboard: TelegramInlineKeyboardButton[][] = [];
				for (const evtObj of events) {
					inline_keyboard.push([{ text: evtObj.details.title, callback_data: `sheet_${evtObj.id}` }]);
				}
				inline_keyboard.push([{ text: i18n.t(user_info, "button.cancel"), style: "danger", callback_data: "close" }]);
				opt.reply_markup = { inline_keyboard };
				await methods.sendMessage(chat_info.id, i18n.t(user_info, "prompt.choose_event"), opt);
			}
		});
		return false;
	}
}

export default TelegramMessagesHandlers;
