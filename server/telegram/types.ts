import type { UserInfo } from "../types.ts";

export interface TelegramChat {
	id: number;
	type?: string;
	title?: string;
	username?: string;
	message_thread_id?: number;
}

export interface TelegramMessageEntity {
	type: string;
	offset: number;
	length: number;
}

export interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: UserInfo;
	text?: string;
	entities?: TelegramMessageEntity[];
	reply_to_message?: TelegramMessage;
	is_topic_message?: boolean;
	message_thread_id?: number;
}

export interface TelegramCallbackQuery {
	id: string;
	from: UserInfo;
	message?: TelegramMessage;
	data?: string;
}

export interface TelegramUpdate {
	update_id?: number;
	message?: TelegramMessage;
	callback_query?: TelegramCallbackQuery;
}

export type ClassifiedUpdateType = "callback_query" | "command" | "message" | "other";

export type ClassifiedTelegramUpdate = TelegramUpdate & {
	type: ClassifiedUpdateType;
};

export interface TelegramMessageInfo {
	message_id: number;
	content: string;
	reply_to_message?: TelegramMessage;
	entities?: TelegramMessageEntity[];
}

export interface TelegramCallbackInfo {
	id: string;
	message_info: TelegramMessage;
	value: string | undefined;
}

export interface TelegramChatTextTypeMap {
	stat: "stat";
	sheet: "sheet";
	other: "other";
}

export type ChatTextType = keyof TelegramChatTextTypeMap;

export interface TelegramReplyParameters {
	message_id: number;
	allow_sending_without_reply: boolean;
}

export interface TelegramInlineKeyboardButton {
	text: string;
	callback_data?: string;
	style?: string;
	copy_text?: { text: string };
}

export interface TelegramSendOptions {
	reply_parameters?: TelegramReplyParameters;
	reply_markup?: {
		inline_keyboard: TelegramInlineKeyboardButton[][];
	};
	[key: string]: unknown;
}
