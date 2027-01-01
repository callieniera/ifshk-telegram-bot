import { functions } from "../helpers/index.ts";
import type { TelegramApiResult, TelegramMessageResult, TelegramMethodsLike } from "../types.ts";

const parse_mode = "HTML";

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

interface LocationInput {
	latitude?: number;
	lat?: number;
	longitude?: number;
	lng?: number;
}

interface ChatPermissions {
	can_send_messages?: boolean;
	can_send_audios?: boolean;
	can_send_documents?: boolean;
	can_send_photos?: boolean;
	can_send_videos?: boolean;
	can_send_video_notes?: boolean;
	can_send_voice_notes?: boolean;
	can_send_polls?: boolean;
	can_send_other_messages?: boolean;
	can_add_web_page_previews?: boolean;
	can_change_info?: boolean;
	can_invite_users?: boolean;
	can_pin_messages?: boolean;
	can_manage_topics?: boolean;
	is_anonymous?: boolean;
	[key: string]: unknown;
}

interface BotMeResult {
	id: number;
	username: string;
	first_name: string;
}

interface BotFileResult {
	file_path: string;
}

interface ErrorWithCode {
	code?: string;
	name?: string;
	message?: string;
}

function isErrorWithCode(value: unknown): value is ErrorWithCode {
	return typeof value === "object" && value !== null;
}

function isTelegramApiResult<T>(value: unknown): value is TelegramApiResult<T> {
	return typeof value === "object" && value !== null;
}

const MAX_TELEGRAM_RETRIES = 10;
const MAX_RETRY_AFTER_SEC = 60;
const REDACTED_KEYS = new Set(["secret_token", "token", "authorization"]);

function redactTelegramLogData(value: unknown, seen = new WeakSet<object>()): unknown {
	if (Array.isArray(value)) {
		if (seen.has(value)) return "[Circular]";
		seen.add(value);
		return value.map((item) => redactTelegramLogData(item, seen));
	}
	if (typeof value === "object" && value !== null) {
		if (seen.has(value)) return "[Circular]";
		seen.add(value);
		const out: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(value)) {
			if (REDACTED_KEYS.has(key.toLowerCase())) {
				out[key] = "[REDACTED]";
			} else {
				out[key] = redactTelegramLogData(val, seen);
			}
		}
		return out;
	}
	return value;
}

class TelegramMethods implements TelegramMethodsLike {
	readonly #token: string;

	readonly #skipMsg: readonly string[] = [
		"Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
		"Bad Request: TOPIC_NOT_MODIFIED",
		"Bad Request: PARTICIPANT_ID_INVALID",
		"Bad Request: chat not found",
		"Bad Request: member not found",
		"Bad Request: message to unpin not found",
		"Bad Request: message can't be deleted for everyone",
		"Bad Request: message to edit not found",
		"Bad Request: message can't be edited",
		"Bad Request: message can't be deleted",
	];

	constructor(token: string) {
		this.#token = token;
	}

	async #telegramAPI<T = unknown>(
		method: string,
		data?: Record<string, unknown>,
		retry?: number
	): Promise<TelegramApiResult<T>> {
		try {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 30 * 1000);

			const response = await fetch(`https://api.telegram.org/bot${this.#token}/${method}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(data),
				signal: controller.signal,
			});
			clearTimeout(timeoutId);
			// Handle server error
			if (!response.ok && response.status >= 500) {
				const nextRetry = (retry ?? 0) + 1;
				if (nextRetry > MAX_TELEGRAM_RETRIES) {
					functions.console("telegram", "Server error retry 10+ :", response.status);
					functions.console("telegram", "", `${JSON.stringify({ method, data: redactTelegramLogData(data) })}`);
					return {};
				}
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					setTimeout(() => void this.#telegramAPI<T>(method, data, nextRetry).then(resolve), 10 * 1000);
				});
			}
			const parsed: unknown = await response.json();
			const result: TelegramApiResult<T> = isTelegramApiResult<T>(parsed) ? parsed : {};

			// Handle rate limiting
			if (!result.ok && result.parameters?.retry_after) {
				const nextRetry = (retry ?? 0) + 1;
				if (nextRetry > MAX_TELEGRAM_RETRIES) {
					functions.console("telegram", "Rate limit retry 10+ :", result.parameters.retry_after);
					functions.console("telegram", "", `${JSON.stringify({ method, data: redactTelegramLogData(data) })}`);
					return {};
				}
				const retryAfterSec = Math.min(Math.max(Number(result.parameters.retry_after) || 0, 0), MAX_RETRY_AFTER_SEC);
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					setTimeout(
						() => void this.#telegramAPI<T>(method, data, nextRetry).then(resolve),
						retryAfterSec * 1000
					);
				});
			}

			if (!result.ok && result.description && this.#skipMsg.indexOf(result.description) > -1) return result;
			else if (!result.ok) {
				functions.console("telegram", "Method error");
				functions.console("telegram", "", `${JSON.stringify({ method, data: redactTelegramLogData(data), result: redactTelegramLogData(result) })}`);
			}
			return result;
		} catch (e: unknown) {
			const err = isErrorWithCode(e) ? e : undefined;
			const nextRetry = (retry ?? 0) + 1;
			if (nextRetry > MAX_TELEGRAM_RETRIES) {
				functions.console("telegram", "Error retry 10+ :", err?.code || err?.name);
				functions.console("telegram", "", `${JSON.stringify({ method, data: redactTelegramLogData(data) })}`);
				return {};
			}
			if (e instanceof TypeError || err?.name === "AbortError") {
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					if (err?.name === "AbortError") void this.#telegramAPI<T>(method, data, nextRetry).then(resolve);
					else setTimeout(() => void this.#telegramAPI<T>(method, data, nextRetry).then(resolve), 15 * 1000);
				});
			}
			functions.console("telegram", "Error details:", err?.message ?? String(e));
			functions.console("telegram", "", `${JSON.stringify({ method, data: redactTelegramLogData(data) })}`);
			return {};
		}
	}

	async sendMessage(
		chat_id: number | string,
		text: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>> {
		return await this.#telegramAPI<TelegramMessageResult>("sendMessage", { parse_mode, chat_id, text, ...additionalOptions });
	}

	async sendPhoto(
		chat_id: number | string,
		text: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>> {
		return await this.#telegramAPI<TelegramMessageResult>("sendPhoto", { parse_mode, chat_id, caption: text, ...additionalOptions });
	}

	async sendPhotoFile(
		chat_id: number | string,
		fileBuffer: Buffer | Uint8Array | Blob,
		filename: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>> {
		const fields: Record<string, string | number> = { chat_id, parse_mode };
		if (additionalOptions) {
			for (const [key, value] of Object.entries(additionalOptions)) {
				if (typeof value === "string" || typeof value === "number") fields[key] = value;
				else if (typeof value === "object" && value !== null) fields[key] = JSON.stringify(value);
			}
		}
		return await this.#telegramAPIMultipart<TelegramMessageResult>("sendPhoto", fields, "photo", fileBuffer, filename);
	}

	async #telegramAPIMultipart<T = unknown>(
		method: string,
		fields: Record<string, string | number>,
		fileField: string,
		fileBuffer: Buffer | Uint8Array | Blob,
		filename: string,
		retry?: number
	): Promise<TelegramApiResult<T>> {
		try {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 120 * 1000);
			const formData = new FormData();
			for (const [key, value] of Object.entries(fields)) formData.append(key, String(value));
			const blob =
				fileBuffer instanceof Blob
					? fileBuffer
					: new Blob([Uint8Array.from(fileBuffer)], { type: "application/octet-stream" });
			formData.append(fileField, blob, filename);
			const response = await fetch(`https://api.telegram.org/bot${this.#token}/${method}`, {
				method: "POST",
				body: formData,
				signal: controller.signal,
			});
			clearTimeout(timeoutId);
			if (!response.ok && response.status >= 500) {
				const nextRetry = (retry ?? 0) + 1;
				if (nextRetry > MAX_TELEGRAM_RETRIES) {
					functions.console("telegram", "Server error retry 10+ :", response.status);
					functions.console("telegram", "", `${JSON.stringify({ method, fields: redactTelegramLogData(fields) })}`);
					return {};
				}
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					setTimeout(
						() => void this.#telegramAPIMultipart<T>(method, fields, fileField, fileBuffer, filename, nextRetry).then(resolve),
						10 * 1000
					);
				});
			}
			const parsed: unknown = await response.json();
			const result: TelegramApiResult<T> = isTelegramApiResult<T>(parsed) ? parsed : {};
			if (!result.ok && result.parameters?.retry_after) {
				const nextRetry = (retry ?? 0) + 1;
				if (nextRetry > MAX_TELEGRAM_RETRIES) {
					functions.console("telegram", "Rate limit retry 10+ :", result.parameters.retry_after);
					functions.console("telegram", "", `${JSON.stringify({ method, fields: redactTelegramLogData(fields) })}`);
					return {};
				}
				const retryAfterSec = Math.min(Math.max(Number(result.parameters.retry_after) || 0, 0), MAX_RETRY_AFTER_SEC);
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					setTimeout(
						() => void this.#telegramAPIMultipart<T>(method, fields, fileField, fileBuffer, filename, nextRetry).then(resolve),
						retryAfterSec * 1000
					);
				});
			}
			if (!result.ok && result.description && this.#skipMsg.indexOf(result.description) > -1) return result;
			else if (!result.ok) {
				functions.console("telegram", "Method error");
				functions.console("telegram", "", `${JSON.stringify({ method, fields: redactTelegramLogData(fields), result: redactTelegramLogData(result) })}`);
			}
			return result;
		} catch (e: unknown) {
			const err = isErrorWithCode(e) ? e : undefined;
			const nextRetry = (retry ?? 0) + 1;
			if (nextRetry > MAX_TELEGRAM_RETRIES) {
				functions.console("telegram", "Error retry 10+ :", err?.code || err?.name);
				functions.console("telegram", "", `${JSON.stringify({ method, fields: redactTelegramLogData(fields) })}`);
				return {};
			}
			if (e instanceof TypeError || err?.name === "AbortError") {
				return await new Promise<TelegramApiResult<T>>((resolve) => {
					if (err?.name === "AbortError") {
						void this.#telegramAPIMultipart<T>(method, fields, fileField, fileBuffer, filename, nextRetry).then(resolve);
					} else {
						setTimeout(
							() => void this.#telegramAPIMultipart<T>(method, fields, fileField, fileBuffer, filename, nextRetry).then(resolve),
							15 * 1000
						);
					}
				});
			}
			functions.console("telegram", "Error details:", err?.message ?? String(e));
			functions.console("telegram", "", `${JSON.stringify({ method, fields: redactTelegramLogData(fields) })}`);
			return {};
		}
	}

	async sendLocation(
		chat_id: number | string,
		location: LocationInput,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>> {
		const latitude = location.latitude ?? location.lat;
		const longitude = location.longitude ?? location.lng;
		return await this.#telegramAPI<TelegramMessageResult>("sendLocation", { parse_mode, chat_id, latitude, longitude, ...additionalOptions });
	}

	async editMessageText(
		chat_id: number | string,
		message_id: number,
		text: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>> {
		return await this.#telegramAPI<TelegramMessageResult>("editMessageText", { parse_mode, chat_id, text, message_id, ...additionalOptions });
	}

	async editMessageMedia(
		chat_id: number | string,
		message_id: number,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("editMessageMedia", { chat_id, message_id, ...additionalOptions });
	}

	async editMessageReplyMarkup(
		chat_id: number | string,
		message_id: number,
		reply_markup?: Record<string, unknown>
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("editMessageReplyMarkup", { chat_id, message_id, reply_markup });
	}

	async deleteMessage(chat_id: number | string, message_id: number): Promise<TelegramApiResult> {
		return await this.#telegramAPI("deleteMessage", { chat_id, message_id });
	}

	async deleteMessages(chat_id: number | string, message_ids: number[]): Promise<TelegramApiResult> {
		return await this.#telegramAPI("deleteMessages", { chat_id, message_ids });
	}

	async sendDocument(
		chat_id: number | string,
		document: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("sendDocument", { chat_id, document, ...additionalOptions });
	}

	async sendChatAction(
		chat_id: number | string,
		action: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("sendChatAction", { chat_id, action, ...additionalOptions });
	}

	async setMessageReaction(chat_id: number | string, message_id: number, emoji?: string | string[]): Promise<TelegramApiResult> {
		const reaction: Array<{ type: "emoji"; emoji: string }> = [];
		if (emoji) {
			if (Array.isArray(emoji)) {
				for (const e of emoji) reaction.push({ type: "emoji", emoji: e });
			} else {
				reaction.push({ type: "emoji", emoji });
			}
		}
		return await this.#telegramAPI("setMessageReaction", { chat_id, message_id, reaction });
	}

	async answerCallbackQuery(
		callback_query_id: string,
		text?: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("answerCallbackQuery", { callback_query_id, text, ...additionalOptions });
	}

	async pinChatMessage(chat_id: number | string, message_id: number): Promise<TelegramApiResult> {
		return await this.#telegramAPI("pinChatMessage", { chat_id, message_id });
	}

	async unpinChatMessage(chat_id: number | string, message_id: number): Promise<TelegramApiResult> {
		return await this.#telegramAPI("unpinChatMessage", { chat_id, message_id });
	}

	async unpinAllChatMessages(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("unpinChatMessage", { chat_id });
	}

	async unpinAllForumTopicMessages(chat_id: number | string, message_thread_id: number): Promise<TelegramApiResult> {
		return await this.#telegramAPI("unpinAllForumTopicMessages", { chat_id, message_thread_id });
	}

	async createForumTopic(chat_id: number | string, name: string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("createForumTopic", { chat_id, name });
	}

	async reopenForumTopic(chat_id: number | string, message_thread_id?: number): Promise<TelegramApiResult> {
		if (message_thread_id) return await this.#telegramAPI("reopenForumTopic", { chat_id, message_thread_id });
		return await this.#telegramAPI("reopenGeneralForumTopic", { chat_id });
	}

	async closeForumTopic(chat_id: number | string, message_thread_id?: number): Promise<TelegramApiResult> {
		if (message_thread_id) return await this.#telegramAPI("closeForumTopic", { chat_id, message_thread_id });
		return await this.#telegramAPI("closeGeneralForumTopic", { chat_id, message_thread_id });
	}

	async deleteForumTopic(chat_id: number | string, message_thread_id: number): Promise<TelegramApiResult> {
		return await this.#telegramAPI("deleteForumTopic", { chat_id, message_thread_id });
	}

	async hideGeneralForumTopic(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("hideGeneralForumTopic", { chat_id });
	}

	async unhideGeneralForumTopic(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("unhideGeneralForumTopic", { chat_id });
	}

	async getFile(file_id: string): Promise<string | null> {
		const res = await this.#telegramAPI<BotFileResult>("getFile", { file_id });
		if (res.ok && res.result) return `https://api.telegram.org/file/bot${this.#token}/${res.result.file_path}`;
		return null;
	}

	async getChatAdministrators(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("getChatAdministrators", { chat_id });
	}

	async banChatMember(chat_id: number | string, user_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("banChatMember", { chat_id, user_id });
	}

	async unbanChatMember(chat_id: number | string, user_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("unbanChatMember", { chat_id, user_id, only_if_banned: true });
	}

	async getChat(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("getChat", { chat_id });
	}

	async getChatMember(chat_id: number | string, user_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("getChatMember", { chat_id, user_id });
	}

	async createChatInviteLink(chat_id: number | string, additionalOptions?: Record<string, unknown>): Promise<TelegramApiResult> {
		return await this.#telegramAPI("createChatInviteLink", { chat_id, creates_join_request: true, ...additionalOptions });
	}

	async revokeChatInviteLink(chat_id: number | string, invite_link: string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("revokeChatInviteLink", { chat_id, invite_link });
	}

	async approveChatJoinRequest(chat_id: number | string, user_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("approveChatJoinRequest", { chat_id, user_id });
	}

	async declineChatJoinRequest(chat_id: number | string, user_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("declineChatJoinRequest", { chat_id, user_id });
	}

	async setChatPermissions(
		chat_id: number | string,
		permissions?: ChatPermissions,
		is_forum?: boolean
	): Promise<TelegramApiResult> {
		const perms: ChatPermissions = permissions ?? {
			can_send_messages: true,
			can_send_audios: true,
			can_send_documents: true,
			can_send_photos: true,
			can_send_videos: true,
			can_send_video_notes: true,
			can_send_voice_notes: true,
			can_send_polls: true,
			can_send_other_messages: true,
			can_add_web_page_previews: true,
			can_change_info: false,
			can_invite_users: false,
			can_pin_messages: false,
		};
		if (is_forum && !perms.can_manage_topics) {
			perms.can_manage_topics = false;
		}
		return await this.#telegramAPI("setChatPermissions", { chat_id, permissions: perms });
	}

	async promoteChatMember(
		chat_id: number | string,
		user_id: number | string,
		permissions: ChatPermissions
	): Promise<TelegramApiResult> {
		const perms: ChatPermissions = { ...permissions };
		if (perms.is_anonymous) perms.is_anonymous = false;
		return await this.#telegramAPI("promoteChatMember", { chat_id, user_id, ...perms });
	}

	async leaveChat(chat_id: number | string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("leaveChat", { chat_id });
	}

	async getMe(): Promise<TelegramApiResult<BotMeResult>> {
		return await this.#telegramAPI<BotMeResult>("getMe");
	}

	async getWebhookInfo(): Promise<TelegramApiResult> {
		return await this.#telegramAPI("getWebhookInfo", {});
	}

	async setWebhook(url: string, secret_token: string, allowed_updates: string[]): Promise<TelegramApiResult> {
		return await this.#telegramAPI("setWebhook", {
			url,
			max_connections: 100,
			drop_pending_updates: false,
			allowed_updates,
			secret_token,
		});
	}

	async deleteWebhook(): Promise<TelegramApiResult> {
		return await this.#telegramAPI("deleteWebhook");
	}

	async getMyDefaultAdministratorRights(): Promise<TelegramApiResult> {
		return await this.#telegramAPI("getMyDefaultAdministratorRights");
	}

	async setMyDefaultAdministratorRights(): Promise<TelegramApiResult> {
		const rights = {
			can_manage_chat: true,
			can_change_info: false,
			can_delete_messages: true,
			can_invite_users: false,
			can_restrict_members: false,
			can_pin_messages: false,
			can_promote_members: false,
			can_manage_video_chat: false,
			can_post_stories: false,
			can_edit_stories: false,
			can_delete_stories: false,
			can_manage_voice_chats: false,
			is_anonymous: false,
		};
		return await this.#telegramAPI("setMyDefaultAdministratorRights", { rights });
	}

	async setMyCommands(
		commands: Array<{ command: string; description: string }>,
		scope?: Record<string, unknown>,
		language_code?: string
	): Promise<TelegramApiResult> {
		return await this.#telegramAPI("setMyCommands", { commands, scope, language_code });
	}

	async deleteMyCommands(scope?: Record<string, unknown>, language_code?: string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("deleteMyCommands", { scope, language_code });
	}

	async deleteMyAllCommands(): Promise<{ ok: true }> {
		const scopes = ["default", "all_private_chats", "all_group_chats", "all_chat_administrators"];
		const languageCodes: Array<string | undefined> = ["ja", "zh", undefined];
		const promises: Promise<TelegramApiResult>[] = [];
		for (const scope of scopes) {
			for (const language_code of languageCodes) {
				promises.push(this.#telegramAPI("deleteMyCommands", { scope: { type: scope }, language_code }));
			}
		}
		await Promise.all(promises);
		return { ok: true };
	}

	async setMyName(name: string): Promise<TelegramApiResult> {
		return await this.#telegramAPI("setMyName", { name });
	}
}

export default TelegramMethods;
