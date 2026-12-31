import type { AppInstances, UserInfo } from "../../types.ts";
import { escapeHtml } from "../methods.ts";
import type { TelegramCallbackInfo, TelegramChat, TelegramSendOptions } from "../types.ts";

class TelegramCallbackqueryHandlers {
	readonly #instances: AppInstances;

	constructor(instances: AppInstances) {
		this.#instances = instances;
	}

	stat(chat_info: TelegramChat, user_info: UserInfo, callback_info: TelegramCallbackInfo): false {
		setImmediate(async () => {
			const i18n = this.#instances.i18n;
			const methods = this.#instances.telegram?.methods;
			const eventsApi = this.#instances.events;
			if (!methods || !eventsApi) return;

			const replyTo = callback_info.message_info.reply_to_message;
			if (replyTo?.message_id === undefined || String(replyTo.text || "").length === 0) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.what_submitting")
				);
				return;
			}
			const opt: TelegramSendOptions = {
				reply_parameters: {
					message_id: replyTo.message_id,
					allow_sending_without_reply: true,
				},
			};
			const events = eventsApi.getCurrentEvent();
			const evtObj = events.find((v) => v.id === Number(callback_info.value));
			if (!evtObj) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.event_not_found"),
					opt
				);
				return;
			}
			evtObj.noteMessage(chat_info.id, callback_info.message_info.message_id);
			const serviceMsg = await methods.editMessageText(
				chat_info.id,
				callback_info.message_info.message_id,
				i18n.t(user_info, "success.submitting"),
				opt
			);
			const submitRes = await evtObj.submit(String(replyTo.text), user_info);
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
		});
		return false;
	}

	sheet(chat_info: TelegramChat, user_info: UserInfo, callback_info: TelegramCallbackInfo): false {
		setImmediate(async () => {
			const i18n = this.#instances.i18n;
			const methods = this.#instances.telegram?.methods;
			const eventsApi = this.#instances.events;
			if (!methods || !eventsApi) return;

			const replyTo = callback_info.message_info.reply_to_message;
			if (replyTo?.message_id === undefined || String(replyTo.text || "").length === 0) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.what_submitting")
				);
				return;
			}
			const opt: TelegramSendOptions = {
				reply_parameters: {
					message_id: replyTo.message_id,
					allow_sending_without_reply: true,
				},
			};
			const events = eventsApi.getLeaderEvents(user_info.username ?? "");
			const evtObj = events.find((v) => v.id === Number(callback_info.value));
			if (!evtObj) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.event_not_found"),
					opt
				);
				return;
			}
			evtObj.noteMessage(chat_info.id, callback_info.message_info.message_id);
			const res = await evtObj.setSheet(String(replyTo.text));
			if (res.ok) {
				eventsApi.scheduleSave();
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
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
				await methods.editMessageText(chat_info.id, callback_info.message_info.message_id, error, opt);
			}
		});
		return false;
	}

	passcode(chat_info: TelegramChat, user_info: UserInfo, callback_info: TelegramCallbackInfo): false {
		setImmediate(async () => {
			const i18n = this.#instances.i18n;
			const methods = this.#instances.telegram?.methods;
			const eventsApi = this.#instances.events;
			if (!methods || !eventsApi) return;

			const replyTo = callback_info.message_info.reply_to_message;
			if (replyTo?.message_id === undefined || String(replyTo.text || "").length === 0) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.what_submitting")
				);
				return;
			}
			const opt: TelegramSendOptions = {
				reply_parameters: {
					message_id: replyTo.message_id,
					allow_sending_without_reply: true,
				},
			};
			const now = new Date();
			const events = eventsApi
				.getLeaderEvents(user_info.username ?? "")
				.filter(
					(evtObj) =>
						evtObj.details.passcodeStartTime &&
						evtObj.details.passcodeEndTime &&
						evtObj.details.passcodeStartTime < now &&
						now < evtObj.details.passcodeEndTime
				);
			const evtObj = events.find((v) => v.id === Number(callback_info.value));
			if (!evtObj) {
				await methods.editMessageText(
					chat_info.id,
					callback_info.message_info.message_id,
					i18n.t(user_info, "error.event_not_found"),
					opt
				);
				return;
			}
			evtObj.noteMessage(chat_info.id, callback_info.message_info.message_id);
			const passcode = String(replyTo.text);
			evtObj.passcode = passcode;
			await methods.editMessageText(
				chat_info.id,
				callback_info.message_info.message_id,
				i18n.t(user_info, "success.passcode_set", { passcode: escapeHtml(passcode) })
			);
		});
		return false;
	}

	close(chat_info: TelegramChat, _user_info: UserInfo, callback_info: TelegramCallbackInfo): false {
		setImmediate(async () => {
			try {
				const ids = [callback_info.message_info.message_id, callback_info.message_info.reply_to_message?.message_id].filter(
					(id): id is number => typeof id === "number"
				);
				await this.#instances.telegram?.methods?.deleteMessages(chat_info.id, ids);
			} catch {
				// Ignore deletion failures on close
			}
		});
		return false;
	}
}

export default TelegramCallbackqueryHandlers;
