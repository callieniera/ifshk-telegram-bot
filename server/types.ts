import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type LocaleKey = "en" | "zh-CN" | "zh-HK";

export type TranslationVars = Record<string, string | number | undefined>;

export interface UserInfo {
	id: number | string;
	username?: string;
	language_code?: string;
	first_name?: string;
	last_name?: string;
	is_bot?: boolean;
}

export interface GoogleServiceAccountCredentials {
	client_email: string;
	private_key: string;
}

export interface AppConfig {
	port: number;
	url: string;
	tgBotToken: string;
	googleServiceAccountJson: string;
}

export interface EventLeader {
	name: string;
	username: string | null;
	id?: number | null;
}

export interface EventDetails {
	eventDateTime: Date | null;
	title: string;
	timezone: string;
	passcodeStartTime: Date;
	mediaEndTime: Date;
	restockTime: Date;
	restockEndTime: Date;
	passcodeEndTime: Date;
	leaderEnl: EventLeader;
	leaderRes: EventLeader;
	baseIntel: string | null | undefined;
	baseGoogle: string | null | undefined;
	restockIntel: string | null | undefined;
	restockGoogle: string | null | undefined;
	channel: string | null | undefined;
}

export interface SerializedEventDetails {
	eventDateTime: Date | string | null;
	title: string;
	timezone: string;
	passcodeStartTime: Date | string;
	mediaEndTime: Date | string;
	restockTime: Date | string;
	restockEndTime: Date | string;
	passcodeEndTime: Date | string;
	leaderEnl: EventLeader;
	leaderRes: EventLeader;
	baseIntel?: string | null;
	baseGoogle?: string | null;
	restockIntel?: string | null;
	restockGoogle?: string | null;
	channel?: string | null;
}

export type EventTestOption = false | { username?: string };

export interface EventUserRecord {
	agentName: string;
	languageCode?: string;
}

export interface SentMessageRecord {
	id: number | string;
	message_id: number;
}

export interface EventInitOptions {
	sheetID?: string | null;
	eventID?: number | null;
	subStat?: string;
	isTest?: EventTestOption;
	details?: EventDetails | SerializedEventDetails;
	users?: Record<string, EventUserRecord | string>;
	qrcodes?: Record<string, SentMessageRecord>;
	passcode?: string;
	sentPasscode?: Record<string, SentMessageRecord>;
	messages?: Record<string, number[]>;
}

export interface EventSaveData {
	sheetID: string | null;
	eventID: number | null;
	subStat: string;
	isTest: EventTestOption;
	details: EventDetails | undefined;
	users: Record<string, EventUserRecord>;
	qrcodes: Record<string, SentMessageRecord>;
	passcode: string | undefined;
	sentPasscode: Record<string, SentMessageRecord>;
	messages: Record<string, number[]>;
}

export type SetSheetResult =
	| { ok: true; sid: string; subStat: string }
	| { ok: false; error: "SHEET_ACCESS_DENIED" | "SHEET_NOT_FOUND" };

export interface SubmitStatNewResult {
	agentName: string;
	agentFaction: string;
}

export interface SubmitStatUpdateResult {
	level: string;
	ap: string;
}

export type SubmitStatResult = SubmitStatNewResult | SubmitStatUpdateResult | string | boolean | undefined;

export interface EventUserStatus {
	agentName: string | null;
	agentFaction: string | null;
	checkedIn: boolean;
	qualifies: boolean;
	apGained: number | null;
	passcode?: string;
}

export interface ParticipatedEntry {
	id: number;
	agentName: string;
}

export interface ReminderRecipients {
	noEndStat: ParticipatedEntry[];
	notMeeting: ParticipatedEntry[];
}

export interface MessageDeletionGroup {
	chat_id: number;
	message_ids: number[];
}

export interface IssuedHttpToken {
	token: string;
	id: string;
	languageCode: string;
}

export interface VerifiedHttpToken {
	id: string;
	languageCode: string | undefined;
}

export interface TelegramApiResult<T = unknown> {
	ok?: boolean;
	result?: T;
	description?: string;
	parameters?: { retry_after?: number };
}

export interface TelegramMessageResult {
	message_id: number;
}

export interface TelegramMethodsLike {
	sendMessage(
		chat_id: number | string,
		text: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>>;
	sendChatAction(
		chat_id: number | string,
		action: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult>;
	sendPhotoFile(
		chat_id: number | string,
		fileBuffer: Buffer | Uint8Array | Blob,
		filename: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>>;
	editMessageText(
		chat_id: number | string,
		message_id: number,
		text: string,
		additionalOptions?: Record<string, unknown>
	): Promise<TelegramApiResult<TelegramMessageResult>>;
	deleteMessage(chat_id: number | string, message_id: number): Promise<TelegramApiResult>;
	deleteMessages(chat_id: number | string, message_ids: number[]): Promise<TelegramApiResult>;
}

export interface TelegramAppLike {
	BOT_USERNAME?: string;
	BOT_USERID?: number;
	methods?: TelegramMethodsLike;
}

export interface GoogleAuthLike {
	getServiceAccountToken(): Promise<string>;
	clearCachedToken(): void;
}

export interface I18nLike {
	resolveLocale(languageCode?: string | null): LocaleKey;
	translate(locale: string, key: string, vars?: TranslationVars): string;
	t(user_info: Pick<UserInfo, "language_code"> | null | undefined, key: string, vars?: TranslationVars): string;
	formatDate(
		date: Parameters<Intl.DateTimeFormat["format"]>[0],
		locale: string,
		options?: Intl.DateTimeFormatOptions
	): string;
}

export interface EventHandlerLike {
	readonly id: number | null;
	readonly isTest: boolean;
	readonly sheetID: string | null;
	details: EventDetails;
	passcode: string | undefined;
	initSync(): Promise<boolean>;
	setLeaderID(leaderKey: "leaderEnl" | "leaderRes", id: number | string): void;
	setSheet(url: string): Promise<SetSheetResult>;
	submit(string: string, user_info: UserInfo): Promise<SubmitStatResult>;
	markParticipated(agentName: string): Promise<string | boolean | number | undefined>;
	getParticipatedList(): Promise<ParticipatedEntry[]>;
	getSentCheckinQrCode(agentName: string): SentMessageRecord | null;
	sentCheckinQrCodeDeleted(agentName: string): void;
	noteMessage(chat_id: number | string | null | undefined, message_id: number | string | null | undefined): void;
	collectMessageDeletions(): MessageDeletionGroup[];
	getCheckinQrDataUrl(agentName: string, agentFaction?: string | null): Promise<string>;
	sendCheckinQRCode(
		user_info: UserInfo,
		agent: { agentName: string; agentFaction: string },
		opt?: Record<string, unknown>
	): Promise<void>;
	getReminderRecipients(): Promise<ReminderRecipients>;
	getLanguageCode(id: number | string): string | undefined;
	getPasscodeRecipients(): Promise<ParticipatedEntry[]>;
	broadcastPasscode(): Promise<void>;
	getUserStatus(id: number | string): Promise<EventUserStatus>;
	exportSaveData(): EventSaveData;
}

export interface EventAppLike {
	initSync(): Promise<boolean>;
	createNewEvent(opt: EventInitOptions): EventHandlerLike;
	noteLeaderSight(user_info: UserInfo | null | undefined): void;
	getLeaderEvents(username: string): EventHandlerLike[];
	getCurrentEvent(): EventHandlerLike[];
	getEvent(eventID: number | string): EventHandlerLike | null;
	destroyEvent(eventID: number): void;
	scheduleSave(): void;
}

export interface HTTPTokenLike {
	issue(languageCode?: string): IssuedHttpToken;
	verify(token?: string | null): VerifiedHttpToken | null;
	readCookie(request: Pick<FastifyRequest, "headers"> | null | undefined): string | null;
	setCookieHeader(reply: FastifyReply, token: string, options?: { sameSite?: string }): FastifyReply;
}

export interface HTTPAppsLike {
	headers: Record<string, string>;
	token: HTTPTokenLike;
}

export type OnCloseHandler = () => void | Promise<void>;

export interface HTTPAppInstances {
	server: FastifyInstance;
	i18n: I18nLike;
	events: Pick<EventAppLike, "getCurrentEvent" | "getEvent">;
	telegram?: Pick<TelegramAppLike, "BOT_USERNAME">;
	http?: HTTPAppsLike;
}

export interface AppInstances {
	server: FastifyInstance;
	onclose: OnCloseHandler[];
	google: GoogleAuthLike;
	i18n: I18nLike;
	events?: EventAppLike;
	http?: HTTPAppsLike;
	telegram?: TelegramAppLike;
}
