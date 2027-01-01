import type { AppInstances, EventInitOptions, UserInfo } from "../../types.ts";
import { escapeHtml } from "../methods.ts";
import type TelegramUtils from "../utils.ts";
import type { TelegramChat, TelegramInlineKeyboardButton, TelegramMessageInfo, TelegramSendOptions } from "../types.ts";

interface CommandHandlerInstances extends AppInstances {
	telegram?: AppInstances["telegram"] & { utils?: TelegramUtils };
}

class TelegramCommandHandlers {
	readonly #instances: CommandHandlerInstances;

	constructor(instances: CommandHandlerInstances) {
		this.#instances = instances;
	}

	start(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): false {
		if (chat_info.id !== user_info.id) return false;
		const content = String(message_info.content || "");
		if (!content.length) return false;
		const idx = content.indexOf("-");
		const [command, value] = idx !== -1 ? [content.slice(0, idx), content.slice(idx + 1)] : [content, undefined];
		switch (command) {
			case "checkin": {
				if (!value) return false;
				const match = value.match(/^(\d+)-(.+)$/);
				if (!match?.[1] || !match[2]) return false;
				const eventID = Number(match[1]);
				let agentName: string;
				try {
					agentName = decodeURIComponent(match[2]);
				} catch {
					return false;
				}
				const safeAgentName = escapeHtml(agentName);
				setImmediate(async () => {
					const i18n = this.#instances.i18n;
					const methods = this.#instances.telegram?.methods;
					const eventsApi = this.#instances.events;
					if (!methods || !eventsApi) return;
					try {
						const evtObj = eventsApi.getLeaderEvents(user_info.username ?? "").find((evt) => evt.id === eventID);
						if (!evtObj) return;
						void methods.deleteMessage(chat_info.id, message_info.message_id);
						const res = await evtObj.markParticipated(agentName);
						if (res === true) return;
						if (res === "Agent not found!" || res === false) {
							await methods.sendMessage(
								chat_info.id,
								`<i>${res === "Agent not found!" ? i18n.t(user_info, "error.agent_not_found") : i18n.t(user_info, "error.participate_failed")}</i>`
							);
							return;
						}
						if (typeof res === "string") {
							void methods.sendMessage(chat_info.id, i18n.t(user_info, "success.checked_in", { agentName: safeAgentName })).then((v) => {
								if (v.ok && v.result) evtObj.noteMessage(chat_info.id, v.result.message_id);
							});
							return;
						} else if (typeof res === "number") {
							const sent = evtObj.getSentCheckinQrCode(agentName);
							if (sent) {
								void methods.deleteMessage(sent.id, sent.message_id).then((v) => {
									if (v.ok) evtObj.sentCheckinQrCodeDeleted(agentName);
								});
								void methods.sendMessage(sent.id, i18n.t(user_info, "success.checked_in_self")).then((v) => {
									if (v.ok && v.result) evtObj.noteMessage(sent.id, v.result.message_id);
								});
								void methods.sendMessage(chat_info.id, i18n.t(user_info, "success.checked_in", { agentName: safeAgentName })).then((v) => {
									if (v.ok && v.result) evtObj.noteMessage(chat_info.id, v.result.message_id);
								});
							}
						} else {
							void methods.sendMessage(chat_info.id, i18n.t(user_info, "success.checked_in_failed", { agentName: safeAgentName })).then((v) => {
								if (v.ok && v.result) evtObj.noteMessage(chat_info.id, v.result.message_id);
							});
						}
					} catch (err) {
						console.error(err);
						void methods.sendMessage(chat_info.id, "<i>Unable to process check-in request.</i>");
					}
				});
				return false;
			}
			default: {
				return false;
			}
		}
	}

	async new(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): Promise<false> {
		const normalizedUserName = typeof user_info.username === "string" ? user_info.username.trim().toLocaleLowerCase() : "";
		if (
			chat_info.id !== user_info.id ||
			!normalizedUserName ||
			!String(message_info.content || "").length ||
			!String(message_info.content).includes("https://fevgames.net/ifs/event/?e=")
		) {
			return false;
		}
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
			const locale = i18n.resolveLocale(user_info.language_code);
			try {
				const parsedUrl = new URL(String(message_info.content).trim());
				const eventIdRaw = parsedUrl.searchParams.get("e") ?? "";
				if (
					parsedUrl.protocol !== "https:" ||
					parsedUrl.hostname !== "fevgames.net" ||
					parsedUrl.pathname !== "/ifs/event/" ||
					!/^\d+$/.test(eventIdRaw)
				) {
					return;
				}
				const eventID = Number(eventIdRaw);
				if (!Number.isSafeInteger(eventID) || eventID <= 0) {
					return;
				}
				const eventObj = eventsApi.createNewEvent({ eventID });
				await eventObj.initSync();
				const details = eventObj.details;
				if (!details) throw new ReferenceError("Unable to retrieve event data.");
				if (Date.now() > details.restockTime.getTime()) throw new RangeError("Event ended.");
				const enlUsername = details.leaderEnl?.username?.trim().toLocaleLowerCase();
				const resUsername = details.leaderRes?.username?.trim().toLocaleLowerCase();
				if (enlUsername !== normalizedUserName && resUsername !== normalizedUserName) {
					if (!eventObj.sheetID) eventsApi.destroyEvent(eventID);
					return;
				}
				const match = details.timezone.match(/([+-])(\d+)/);
				const formattedOffset = match?.[1] && match[2] ? `${match[1]}${match[2].padStart(2, "0")}:00` : "+00:00";
				const fromTime = Temporal.Instant.fromEpochMilliseconds(details.passcodeStartTime.getTime());
				const tillTime = Temporal.Instant.fromEpochMilliseconds(
					details.passcodeEndTime.getTime() + (eventObj.isTest ? 15 * 60 * 1000 : 2 * 60 * 60 * 1000)
				);
				const broadcastTime = Temporal.Instant.fromEpochMilliseconds(details.restockTime.getTime());
				const zonedFrom = fromTime.toZonedDateTimeISO(formattedOffset);
				const zonedTill = tillTime.toZonedDateTimeISO(formattedOffset);
				const zonedBroadcast = broadcastTime.toZonedDateTimeISO(formattedOffset);
				const dateOpt: Intl.DateTimeFormatOptions = { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "medium" };
				const text = [
					i18n.t(user_info, "new.event_added", { title: escapeHtml(details.title) }),
					"",
					i18n.t(user_info, "new.timezone", { timezone: escapeHtml(details.timezone) }),
					i18n.t(user_info, "new.accept_from", {
						date: i18n.formatDate(zonedFrom.toInstant(), locale, { ...dateOpt, timeZone: zonedFrom.timeZoneId }),
					}),
					i18n.t(user_info, "new.accept_till", {
						date: i18n.formatDate(zonedTill.toInstant(), locale, { ...dateOpt, timeZone: zonedTill.timeZoneId }),
					}),
					i18n.t(user_info, "new.remind_broadcast", {
						date: i18n.formatDate(zonedBroadcast.toInstant(), locale, { ...dateOpt, timeZone: zonedBroadcast.timeZoneId }),
					}),
				];
				delete opt.reply_parameters;
				void methods.deleteMessage(chat_info.id, message_info.message_id);
				void methods.sendMessage(chat_info.id, text.join("\n"), opt);
			} catch (err) {
				console.error(err);
				void methods.sendMessage(chat_info.id, "<i>Unable to add event.</i>", opt);
			}
		});
		return false;
	}

	async test(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): Promise<false> {
		if (chat_info.id !== user_info.id || !this.#instances.telegram?.utils?.isGlobalAdmin(user_info)) return false;
		const eventOpt: EventInitOptions = {
			isTest: {
				username: user_info.username,
			},
		};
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
			const locale = i18n.resolveLocale(user_info.language_code);
			try {
				const eventObj = eventsApi.createNewEvent(eventOpt);
				await eventObj.initSync();
				const details = eventObj.details;
				const match = details.timezone.match(/([+-])(\d+)/);
				const formattedOffset = match?.[1] && match[2] ? `${match[1]}${match[2].padStart(2, "0")}:00` : "+00:00";
				const fromTime = Temporal.Instant.fromEpochMilliseconds(details.passcodeStartTime.getTime());
				const tillTime = Temporal.Instant.fromEpochMilliseconds(
					details.passcodeEndTime.getTime() + (eventObj.isTest ? 15 * 60 * 1000 : 2 * 60 * 60 * 1000)
				);
				const broadcastTime = Temporal.Instant.fromEpochMilliseconds(details.restockTime.getTime());
				const zonedFrom = fromTime.toZonedDateTimeISO(formattedOffset);
				const zonedTill = tillTime.toZonedDateTimeISO(formattedOffset);
				const zonedBroadcast = broadcastTime.toZonedDateTimeISO(formattedOffset);
				const dateOpt: Intl.DateTimeFormatOptions = { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "medium" };
				const text = [
					i18n.t(user_info, "new.event_added_test", {
						title: escapeHtml(details.title),
						id: escapeHtml(String(eventObj.id ?? "")),
					}),
					"",
					i18n.t(user_info, "new.timezone", { timezone: escapeHtml(details.timezone) }),
					i18n.t(user_info, "new.accept_from", {
						date: i18n.formatDate(zonedFrom.toInstant(), locale, { ...dateOpt, timeZone: zonedFrom.timeZoneId }),
					}),
					i18n.t(user_info, "new.accept_till", {
						date: i18n.formatDate(zonedTill.toInstant(), locale, { ...dateOpt, timeZone: zonedTill.timeZoneId }),
					}),
					i18n.t(user_info, "new.remind_broadcast", {
						date: i18n.formatDate(zonedBroadcast.toInstant(), locale, { ...dateOpt, timeZone: zonedBroadcast.timeZoneId }),
					}),
				];
				delete opt.reply_parameters;
				void methods.deleteMessage(chat_info.id, message_info.message_id);
				void methods.sendMessage(chat_info.id, text.join("\n"), opt);
			} catch (err) {
				console.error(err);
				void methods.sendMessage(chat_info.id, "<i>Unable to create test event.</i>", opt);
			}
		});
		return false;
	}

	passcode(chat_info: TelegramChat, user_info: UserInfo, message_info: TelegramMessageInfo): false {
		if (chat_info.id !== user_info.id) return false;
		const content = String(message_info.content || "");
		if (!content.length) return false;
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
			try {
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
				if (!events.length) return;
				else if (events.length === 1 && events[0]) {
					const evtObj = events[0];
					evtObj.noteMessage(chat_info.id, message_info.message_id);
					evtObj.passcode = content;
					const passcodeRes = await methods.sendMessage(
						chat_info.id,
						i18n.t(user_info, "success.passcode_set", { passcode: escapeHtml(content) }),
						opt
					);
					if (passcodeRes.ok && passcodeRes.result) evtObj.noteMessage(chat_info.id, passcodeRes.result.message_id);
					return;
				} else {
					const inline_keyboard: TelegramInlineKeyboardButton[][] = [];
					for (const evtObj of events) {
						inline_keyboard.push([{ text: evtObj.details.title, callback_data: `passcode_${evtObj.id}` }]);
					}
					inline_keyboard.push([{ text: i18n.t(user_info, "button.cancel"), style: "danger", callback_data: "close" }]);
					opt.reply_markup = { inline_keyboard };
					await methods.sendMessage(chat_info.id, i18n.t(user_info, "prompt.choose_event"), opt);
				}
			} catch (err) {
				console.error(err);
			}
		});
		return false;
	}
}

export default TelegramCommandHandlers;
