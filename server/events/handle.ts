import { getRange, updateRange, resolveTab, indexToA1, SheetsApiError, type SheetCellValue } from "./sheets.ts";
import { JSDOM } from "jsdom";
import * as nodeCanvas from "canvas";
import QRCodeStyling, { type Options as QRCodeStylingOptions } from "qr-code-styling";
import { escapeHtml } from "../telegram/methods.ts";

type QRCodeStylingConstructor = typeof QRCodeStyling.default;
const QRCodeStylingCtor: QRCodeStylingConstructor =
	"default" in QRCodeStyling && typeof QRCodeStyling.default === "function"
		? QRCodeStyling.default
		: (QRCodeStyling as unknown as QRCodeStylingConstructor);
import type {
	AppInstances,
	EventDetails,
	EventHandlerLike,
	EventInitOptions,
	EventSaveData,
	EventTestOption,
	EventUserRecord,
	EventUserStatus,
	MessageDeletionGroup,
	ParticipatedEntry,
	ReminderRecipients,
	SentMessageRecord,
	SerializedEventDetails,
	SetSheetResult,
	SubmitStatResult,
	UserInfo,
} from "../types.ts";

interface InternalEventOptions {
	sheetID: string | null;
	eventID: number | null;
	subStat: string;
	isTest: EventTestOption;
}

interface ParsedStatValues {
	[key: string]: string | number | undefined;
}

type ParseStatResult =
	| { ok: true; values: ParsedStatValues; error?: undefined }
	| { ok: false; error: string; values?: undefined };

interface SubmitEntryPayload {
	agentName: string;
	agentFaction: string;
	level: number;
	lifetimeAP: number;
	subStat: number;
	id: number | string;
}

class EventHandlers implements EventHandlerLike {
	readonly #instances: AppInstances;

	readonly #opt: InternalEventOptions = {
		sheetID: null,
		eventID: null,
		subStat: "Distance Walked",
		isTest: false,
	};

	#inited: Array<(value: boolean) => void> | true = [];
	#details: EventDetails | undefined;
	#mutexTail: Promise<void> = Promise.resolve();
	#userMap = new Map<number | string, EventUserRecord>();
	#sentCheckinQrCode = new Map<string, SentMessageRecord>();
	#sentPasscode = new Map<string, SentMessageRecord>();
	#messages = new Map<string, Set<number>>();
	#passcode: string | undefined;
	readonly #userStatusCache = new Map<string, EventUserStatus>();

	constructor(instances: AppInstances, opt: EventInitOptions) {
		this.#instances = instances;
		if (opt.sheetID !== undefined) this.#opt.sheetID = opt.sheetID;
		if (opt.eventID !== undefined) this.#opt.eventID = opt.eventID;
		if (opt.subStat !== undefined) this.#opt.subStat = opt.subStat;
		if (opt.isTest !== undefined) this.#opt.isTest = opt.isTest;

		if (opt.details) this.details = opt.details;
		if (opt.users) this.users = opt.users;
		if (opt.qrcodes) this.#sentCheckinQrCode = new Map(Object.entries(opt.qrcodes));
		if (opt.passcode) this.#passcode = opt.passcode;
		if (opt.sentPasscode) this.#sentPasscode = new Map(Object.entries(opt.sentPasscode));
		if (opt.messages) {
			this.#messages = new Map(
				Object.entries(opt.messages).map(([chat_id, ids]) => [String(chat_id), new Set((ids || []).map((v) => Number(v)))])
			);
		}
		void this.#initOnStart();
	}

	get isTest(): boolean {
		return !!this.#opt.isTest;
	}

	async #initOnStart(): Promise<void> {
		if (this.#opt.isTest && !this.#details) {
			const now = new Date();
			const testUsername = typeof this.#opt.isTest === "object" && this.#opt.isTest.username ? this.#opt.isTest.username : "";
			this.#details = {
				eventDateTime: now,
				title: `Test ${now.toLocaleString()}`,
				timezone: "UTC+8",
				passcodeStartTime: now,
				mediaEndTime: new Date(now.getTime() + 15 * 60 * 1000),
				restockTime: new Date(now.getTime() + 15 * 60 * 1000),
				restockEndTime: new Date(now.getTime() + 30 * 60 * 1000),
				passcodeEndTime: new Date(now.getTime() + 30 * 60 * 1000),
				leaderEnl: { name: testUsername, username: String(testUsername).toLocaleLowerCase(), id: null },
				leaderRes: { name: testUsername, username: String(testUsername).toLocaleLowerCase(), id: null },
				baseIntel: null,
				baseGoogle: null,
				restockIntel: null,
				restockGoogle: null,
				channel: null,
			};
		} else if (!this.#details) {
			try {
				await this.#retrieveEventData();
			} catch (err) {
				console.error(err);
				if (Array.isArray(this.#inited)) {
					for (const r of this.#inited) r(false);
				}
				this.#inited = true;
				return;
			}
		}
		if (Array.isArray(this.#inited)) {
			for (const r of this.#inited) r(true);
		}
		this.#inited = true;
	}

	async initSync(): Promise<boolean> {
		if (this.#inited === true) return true;
		const waiters = this.#inited;
		return await new Promise<boolean>((r) => waiters.push(r));
	}

	set details(data: EventDetails | SerializedEventDetails) {
		this.#details = {
			...data,
			eventDateTime: data.eventDateTime !== null ? new Date(data.eventDateTime) : null,
			passcodeStartTime: new Date(data.passcodeStartTime),
			mediaEndTime: new Date(data.mediaEndTime),
			restockTime: new Date(data.restockTime),
			restockEndTime: new Date(data.restockEndTime),
			passcodeEndTime: new Date(data.passcodeEndTime),
			baseIntel: data.baseIntel ?? null,
			baseGoogle: data.baseGoogle ?? null,
			restockIntel: data.restockIntel ?? null,
			restockGoogle: data.restockGoogle ?? null,
			channel: data.channel ?? null,
		};
	}

	get details(): EventDetails {
		return structuredClone(this.#details) as EventDetails;
	}

	setLeaderID(leaderKey: "leaderEnl" | "leaderRes", id: number | string): void {
		if (!this.#details) return;
		const leader = this.#details[leaderKey];
		if (!leader || leader.id) return;
		const numericID = Number(id);
		if (Number.isNaN(numericID)) return;
		leader.id = numericID;
		this.#instances.events?.scheduleSave();
	}

	async #retrieveEventData(): Promise<void> {
		this.#details = await retrieveEventData(this.#opt.eventID);
	}

	get id(): number | null {
		return this.#opt.eventID;
	}

	#extractSpreadsheetId(url: string): string | null {
		if (!url) return null;
		const match = String(url).match(/\/d\/([a-zA-Z0-9_-]+)\//);
		return match?.[1] ?? null;
	}

	async setSheet(url: string): Promise<SetSheetResult> {
		const sid = this.#extractSpreadsheetId(url);
		if (!sid) return { ok: false, error: "SHEET_NOT_FOUND" };
		const token = await this.#instances.google.getServiceAccountToken();
		try {
			await resolveTab(token, sid, 0);
			this.#opt.sheetID = sid;
			const headers = await getRange(token, sid, "'Data'!O1");
			const subStat = headers[0]?.[0] ? String(headers[0][0]) : null;
			if (subStat && this.#StatKeys.includes(subStat)) this.#opt.subStat = subStat;
			return { ok: true, sid, subStat: this.#opt.subStat };
		} catch (err) {
			if (err instanceof SheetsApiError) {
				if (err.status === 403) return { ok: false, error: "SHEET_ACCESS_DENIED" };
				if (err.status === 404) return { ok: false, error: "SHEET_NOT_FOUND" };
			}
			throw err;
		}
	}

	get sheetID(): string | null {
		return this.#opt.sheetID;
	}

	async #getRowByAgentName(agentName: string, user_info?: UserInfo): Promise<number | false> {
		if (!this.#opt.sheetID) return false;
		const token = await this.#instances.google.getServiceAccountToken();
		const agentNameIdArr = await getRange(token, this.#opt.sheetID, `'Data'!C:E`);
		agentNameIdArr.splice(0, 1);
		const idx = agentNameIdArr
			.map(([, , v]) => (v && typeof v === "string" ? v.toLocaleLowerCase() : v))
			.indexOf(agentName.toLocaleLowerCase());
		if (user_info) {
			const idCheckIdx = agentNameIdArr.findIndex(([idValue]) => idValue && String(idValue) === String(user_info.id));
			if (idCheckIdx > -1 && idCheckIdx !== idx) return false;
		}
		return idx > -1 ? idx + 2 : idx;
	}

	async handleQueue(): Promise<() => void> {
		const previous = this.#mutexTail;
		let release!: () => void;
		this.#mutexTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		return release;
	}

	set users(object: Record<string, EventUserRecord | string>) {
		this.#userMap = new Map(
			Object.entries(object).map(([key, info]) => {
				const record: EventUserRecord =
					typeof info === "object" && info !== null ? info : { agentName: String(info), languageCode: undefined };
				return [Number(key), record];
			})
		);
	}

	async submit(string: string, user_info: UserInfo): Promise<SubmitStatResult> {
		const i18n = this.#instances.i18n;
		const parsed = this.#stringParser(string);
		if (!parsed.ok) return i18n.t(user_info, "error.parse_failed", { error: parsed.error || i18n.t(user_info, "error.parse_unknown") });
		const values = parsed.values;
		const subStatName = this.#opt.subStat.split(" ").join("");
		// Validate required fields
		const requiredKeys = ["AgentName", "AgentFaction", "Date(yyyy-mm-dd)", "Time(hh:mm:ss)", "Level", "LifetimeAP", subStatName];
		for (const key of requiredKeys) {
			if (values[key] === undefined || values[key] === "") {
				return i18n.t(user_info, "error.missing_field", { field: key });
			}
		}
		const agentName = String(values.AgentName);
		const agentFaction = String(values.AgentFaction);
		const dateStr = String(values["Date(yyyy-mm-dd)"]);
		const timeStr = String(values["Time(hh:mm:ss)"]);
		if (!this.#isStatFresh(dateStr, timeStr)) return i18n.t(user_info, "error.stat_stale");
		const level = Number(values.Level);
		const lifetimeAP = Number(values.LifetimeAP);
		const subStat = Number(values[subStatName]);
		const release = await this.handleQueue();
		try {
			await this.initSync();
			const idx = await this.#getRowByAgentName(agentName, user_info);
			if (idx === false) return i18n.t(user_info, "error.account_not_match");
			const value: SubmitEntryPayload = { agentName, agentFaction, level, lifetimeAP, subStat, id: user_info.id };
			const res = idx === -1 ? await this.#buildNewEntry(value) : await this.#updateEntry(idx, value, user_info);
			if (res) this.#userStatusCache.delete(String(user_info.id));
			if (res && idx === -1) {
				this.#userMap.set(user_info.id, { agentName, languageCode: user_info.language_code });
				this.#instances.events?.scheduleSave();
				return { agentName, agentFaction };
			}
			return res;
		} catch (e) {
			console.error(e);
			return undefined;
		} finally {
			release();
		}
	}

	async markParticipated(agentName: string): Promise<string | boolean | number | undefined> {
		const release = await this.handleQueue();
		try {
			await this.initSync();
			const idx = await this.#getRowByAgentName(agentName);
			if (idx === false || idx === -1) return `Agent not found!`;
			if (!this.#opt.sheetID) return false;
			const token = await this.#instances.google.getServiceAccountToken();
			const rows = await getRange(token, this.#opt.sheetID, `'Data'!A${idx}:C${idx}`);
			const [value, , id] = rows[0] ?? [];
			if (value === "TRUE") return true;
			try {
				await updateRange(token, this.#opt.sheetID, `'Data'!A${idx}`, [[true]]);
				this.#userStatusCache.delete(String(id));
				return Number.isNaN(Number(id)) ? String(id) : Number(id);
			} catch (err) {
				console.error(err);
				return false;
			}
		} catch (e) {
			console.error(e);
			return undefined;
		} finally {
			release();
		}
	}

	async getParticipatedList(): Promise<ParticipatedEntry[]> {
		await this.initSync();
		if (!this.#opt.sheetID) return [];
		const token = await this.#instances.google.getServiceAccountToken();
		const value = await getRange(token, this.#opt.sheetID, "'Data'!A:E");
		value.splice(0, 1);
		return value
			.filter((v) => v.length >= 5 && v[0] === "TRUE")
			.map((v) => ({ id: Number(v[2]), agentName: v[4] ?? "" }));
	}

	async #buildNewEntry(values: SubmitEntryPayload): Promise<boolean> {
		if (!this.#opt.sheetID) return false;
		const token = await this.#instances.google.getServiceAccountToken();
		const header = await getRange(token, this.#opt.sheetID, "'Data'!1:1");
		const agentNameColumn = (header[0] ?? []).findIndex((v) => v.includes("Agent Name"));
		const columnA1 = indexToA1(agentNameColumn);
		const agentNameArr = await getRange(token, this.#opt.sheetID, `'Data'!${columnA1}:${columnA1}`);
		const idx = agentNameArr.length + 1;
		try {
			await updateRange(token, this.#opt.sheetID, `'Data'!A${idx}:M${idx}`, [
				[
					false,
					false,
					values.id,
					undefined,
					values.agentName,
					values.agentFaction,
					values.level,
					undefined,
					undefined,
					values.lifetimeAP,
					undefined,
					undefined,
					values.subStat,
				],
			]);
			return true;
		} catch (err) {
			console.error(err);
			return false;
		}
	}

	async #updateEntry(idx: number, values: SubmitEntryPayload, user_info: UserInfo): Promise<SubmitStatResult> {
		if (!this.#opt.sheetID) return false;
		const i18n = this.#instances.i18n;
		const token = await this.#instances.google.getServiceAccountToken();
		const currentValue = await getRange(token, this.#opt.sheetID, `'Data'!A${idx}:O${idx}`);
		const newValue: SheetCellValue[] = (currentValue[0] ?? []).map((v): SheetCellValue => {
			if (v === "FALSE" || v === "TRUE") return v === "TRUE";
			if (v === "") return undefined;
			if (!Number.isNaN(Number(v))) return Number(v);
			return v;
		});
		if (values.id !== newValue[2]) return i18n.t(user_info, "error.account_not_match");
		const startAP = Number(newValue[9]);
		if (values.lifetimeAP > startAP) {
			newValue[7] = values.level;
			newValue[8] = undefined;
			newValue[10] = values.lifetimeAP;
			newValue[11] = undefined;
			newValue[13] = values.subStat;
			newValue[14] = undefined;
		} else {
			return i18n.t(user_info, "error.lifetime_ap");
		}
		try {
			await updateRange(token, this.#opt.sheetID, `'Data'!A${idx}:O${idx}`, [newValue]);
			void this.#maybeSendPasscode(values, newValue);
			const startLevel = Number(newValue[6]);
			const levelDiff = values.level - startLevel;
			const apDiff = values.lifetimeAP - startAP;
			return {
				level: levelDiff < 0 ? "Recursed" : `+${levelDiff}`,
				ap: `+${apDiff}${apDiff >= 10000 ? " ✅ " : ""}`,
			};
		} catch (err) {
			console.error(err);
			return false;
		}
	}

	readonly #StatKeys: string[] = [
		"Time Span",
		"Agent Name",
		"Agent Faction",
		"Date (yyyy-mm-dd)",
		"Time (hh:mm:ss)",
		"Level",
		"Lifetime AP",
		"Current AP",
		"Unique Portals Visited",
		"Unique Portals Drone Visited",
		"Furthest Drone Distance",
		"Portals Discovered",
		"Seer Points",
		"XM Collected",
		"OPR Agreements",
		"Portal Scans Uploaded",
		"Uniques Scout Controlled",
		"Resonators Deployed",
		"Links Created",
		"Control Fields Created",
		"Mind Units Captured",
		"Longest Link Ever Created",
		"Largest Control Field",
		"XM Recharged",
		"Portals Captured",
		"Unique Portals Captured",
		"Mods Deployed",
		"Hacks",
		"Drone Hacks",
		"Glyph Hack Points",
		"Overclock Hack Points",
		"Completed Hackstreaks",
		"Longest Sojourner Streak",
		"Resonators Destroyed",
		"Portals Neutralized",
		"Enemy Links Destroyed",
		"Enemy Fields Destroyed",
		"Battle Beacon Combatant",
		"Drones Returned",
		"Machina Links Destroyed",
		"Machina Resonators Destroyed",
		"Machina Portals Neutralized",
		"Machina Portals Reclaimed",
		"Max Time Portal Held",
		"Max Time Link Maintained",
		"Max Link Length x Days",
		"Max Time Field Held",
		"Largest Field MUs x Days",
		"Forced Drone Recalls",
		"Distance Walked",
		"Kinetic Capsules Completed",
		"Unique Missions Completed",
		"Research Bounties Completed",
		"Research Days Completed",
		"Mission Day(s) Attended",
		"NL-1331 Meetup(s) Attended",
		"First Saturday Events",
		"Second Sunday Events",
		"Clear Fields Events",
		"OPR Live Events",
		"Prime Challenges",
		"Intel Ops Missions",
		"Stealth Ops Missions",
		"Urban Ops Missions",
		"Agents Recruited",
		"Recursions",
		"Months Subscribed",
	];

	#stringParser(string: string): ParseStatResult {
		return parseStatBlock(string, this.#StatKeys);
	}

	getSentCheckinQrCode(agentName: string): SentMessageRecord | null {
		return this.#sentCheckinQrCode.get(agentName) ?? null;
	}

	sentCheckinQrCodeDeleted(agentName: string): void {
		this.#sentCheckinQrCode.delete(agentName);
		this.#instances.events?.scheduleSave();
	}

	// Record any message (user or bot) tied to this event so it can be deleted on destroy.
	noteMessage(chat_id: number | string | null | undefined, message_id: number | string | null | undefined): void {
		if (chat_id == null || message_id == null) return;
		const key = String(chat_id);
		const numeric = Number(message_id);
		if (Number.isNaN(numeric)) return;
		let set = this.#messages.get(key);
		if (!set) {
			set = new Set<number>();
			this.#messages.set(key, set);
		}
		set.add(numeric);
		this.#instances.events?.scheduleSave();
	}

	// Collect all tracked message_ids grouped by chat_id, chunked to 100 (Telegram deleteMessages cap).
	collectMessageDeletions(): MessageDeletionGroup[] {
		const groups = new Map<string, Set<number>>();
		const add = (chat_id: number | string | undefined, message_id: number | undefined): void => {
			if (chat_id == null || message_id == null) return;
			const key = String(chat_id);
			const numeric = Number(message_id);
			if (Number.isNaN(numeric)) return;
			let set = groups.get(key);
			if (!set) {
				set = new Set<number>();
				groups.set(key, set);
			}
			set.add(numeric);
		};

		// Generic registry (user messages + bot confirmations).
		for (const [chat_id, set] of this.#messages.entries()) {
			for (const id of set) add(chat_id, id);
		}

		// Existing per-agent bot message maps: { id, message_id }.
		for (const entry of this.#sentCheckinQrCode.values()) add(entry.id, entry.message_id);
		for (const entry of this.#sentPasscode.values()) add(entry.id, entry.message_id);

		const result: MessageDeletionGroup[] = [];
		for (const [chat_id, set] of groups.entries()) {
			const ids = [...set];
			for (let i = 0; i < ids.length; i += 100) result.push({ chat_id: Number(chat_id), message_ids: ids.slice(i, i + 100) });
		}
		return result;
	}

	// Build the qr-code-styling options for an event check-in QR. Shared by the
	// Telegram photo path (getRawData -> Buffer) and the web data-URL path so both
	// render an identical QR (same dimensions, colors, and deep link).
	#qrOptions(agentName: string, agentFaction?: string | null): QRCodeStylingOptions {
		const faction = String(agentFaction || "unknown").toLocaleLowerCase();
		return {
			width: 1080,
			height: 1080,
			data: `https://t.me/${process.env.TG_BOT_USERNAME}?start=checkin-${this.#opt.eventID}-${agentName}`,
			dotsOptions: {
				color: faction.includes("enl") ? "#19c37d" : faction.includes("res") ? "#0b5a7a" : "#ffffff",
				type: "extra-rounded",
			},
			backgroundOptions: {
				color: "#000000",
			},
			imageOptions: {
				saveAsBlob: true,
				crossOrigin: "anonymous",
				margin: 10,
				imageSize: 0.6,
			},
			margin: 54,
		};
	}

	// Generate the check-in QR as a self-contained data:image/png;base64 URL for the
	// web client to render in an <img>. Mirrors sendCheckinQRCode (same options via
	// #qrOptions) but returns a data URL instead of a Buffer for Telegram.
	async getCheckinQrDataUrl(agentName: string, agentFaction?: string | null): Promise<string> {
		const qrCodeImage = new QRCodeStylingCtor({
			jsdom: JSDOM, // this is required
			nodeCanvas, // this is required
			...this.#qrOptions(agentName, agentFaction),
		});
		const raw = await qrCodeImage.getRawData("png");
		if (!raw) throw new Error("Failed to generate check-in QR code");
		const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(await raw.arrayBuffer());
		return `data:image/png;base64,${buffer.toString("base64")}`;
	}

	async sendCheckinQRCode(
		user_info: UserInfo,
		{ agentName, agentFaction }: { agentName: string; agentFaction: string },
		opt?: Record<string, unknown>
	): Promise<void> {
		const methods = this.#instances.telegram?.methods;
		if (!methods) return;
		try {
			const qrCodeImage = new QRCodeStylingCtor({
				jsdom: JSDOM, // this is required
				nodeCanvas, // this is required
				...this.#qrOptions(agentName, agentFaction),
			});
			const filePromise = qrCodeImage.getRawData("png");
			const i18n = this.#instances.i18n;
			const message_options: Record<string, unknown> = {
				...opt,
				caption: i18n.t(user_info, "event.checkin_qrcode"),
				parse_mode: "html",
				show_caption_above_media: "true",
				protect_content: "true",
			};
			await methods.sendChatAction(user_info.id, "upload_photo");
			const file = await filePromise;
			if (!file) throw new Error("Failed to generate check-in QR code");
			const tg_res = await methods.sendPhotoFile(user_info.id, file, "qrcode.png", message_options);
			if (tg_res.ok && tg_res.result) {
				this.#sentCheckinQrCode.set(agentName, { id: user_info.id, message_id: tg_res.result.message_id });
				this.#instances.events?.scheduleSave();
			}
		} catch (err) {
			console.error(err);
			const tg_res = await methods.sendMessage(user_info.id, this.#instances.i18n.t(user_info, "error.qr_failed"), opt);
			if (tg_res.ok && tg_res.result) {
				this.#sentCheckinQrCode.set(agentName, { id: user_info.id, message_id: tg_res.result.message_id });
				this.#instances.events?.scheduleSave();
			}
		}
	}

	get passcode(): string | undefined {
		return this.#passcode;
	}

	set passcode(value: string | undefined) {
		this.#passcode = value !== undefined ? String(value) : undefined;
		this.#userStatusCache.clear();
		this.#instances.events?.scheduleSave();
	}

	async getReminderRecipients(): Promise<ReminderRecipients> {
		await this.initSync();
		const noEndStat: ParticipatedEntry[] = [];
		const notMeeting: ParticipatedEntry[] = [];
		if (!this.#opt.sheetID) return { noEndStat, notMeeting };
		const token = await this.#instances.google.getServiceAccountToken();
		const rows = await getRange(token, this.#opt.sheetID, "'Data'!A:O");
		rows.splice(0, 1);
		const seen = { noEndStat: new Set<number>(), notMeeting: new Set<number>() };
		for (const row of rows) {
			const id = Number(row[2]);
			if (!id || Number.isNaN(id)) continue;
			const h = row[7];
			const j = Number(row[9]);
			const k = row[10];
			const agentName = row[4] ?? "";
			const hFilled = h !== "" && h != null;
			if (!hFilled) {
				if (seen.noEndStat.has(id)) continue;
				seen.noEndStat.add(id);
				noEndStat.push({ id, agentName });
				continue;
			}
			const apGained = Number(k) - j;
			if (!(apGained >= 10000)) {
				if (seen.notMeeting.has(id)) continue;
				seen.notMeeting.add(id);
				notMeeting.push({ id, agentName });
			}
		}
		return { noEndStat, notMeeting };
	}

	#isStatFresh(dateStr: string, timeStr: string): boolean {
		const timezone = this.#details?.timezone;
		if (!timezone) return false;
		const m = String(timezone).match(/([+-])(\d+)/);
		if (!m?.[1] || !m[2]) return false;
		const offset = m[1] === "+" ? -Number(m[2]) : Number(m[2]);
		const parts = String(dateStr).split("-").map(Number);
		if (parts.length < 3) return false;
		const [y, mo, d] = parts;
		if (y === undefined || mo === undefined || d === undefined || [y, mo, d].some((v) => Number.isNaN(v))) return false;
		const tparts = String(timeStr).split(":").map(Number);
		const [h, mi, s] = tparts;
		if (h === undefined || mi === undefined || Number.isNaN(h) || Number.isNaN(mi)) return false;
		const localMs = Date.UTC(y, mo - 1, d, h, mi || 0, s || 0);
		const statTime = localMs + offset * 3600 * 1000;
		const diffMin = (Date.now() - statTime) / 60000;
		return diffMin <= 5 && diffMin >= -1;
	}

	#rowQualifiesForPasscode(row: SheetCellValue[]): boolean {
		// Column C (idx 2) must be a non-empty id (numeric Telegram id or HTTP uuid).
		const id = row[2];
		if (id === "" || id == null || String(id).trim() === "") return false;
		// Column A (idx 0) must be TRUE (participated)
		const a = row[0];
		if (a !== "TRUE" && a !== "true" && a !== true) return false;
		// Column H (idx 7) and Column K (idx 10) must not be blank
		const h = row[7];
		const k = row[10];
		if (h === "" || h == null || k === "" || k == null || Number.isNaN(Number(k))) return false;
		// Column K - Column J (idx 9) must be >= 10000
		const j = Number(row[9]);
		return Number(k) - j >= 10000;
	}

	getLanguageCode(id: number | string): string | undefined {
		return this.#userMap.get(Number(id))?.languageCode;
	}

	async getPasscodeRecipients(): Promise<ParticipatedEntry[]> {
		await this.initSync();
		const recipients: ParticipatedEntry[] = [];
		if (!this.#opt.sheetID) return recipients;
		const token = await this.#instances.google.getServiceAccountToken();
		const rows = await getRange(token, this.#opt.sheetID, "'Data'!A:O");
		rows.splice(0, 1);
		const seen = { agentName: new Set<string>(), id: new Set<number>() };
		for (const row of rows) {
			if (!this.#rowQualifiesForPasscode(row)) continue;
			const agentName = String(row[4]).toLocaleLowerCase();
			const id = Number(row[2]);
			if (!id || Number.isNaN(id) || seen.id.has(id) || seen.agentName.has(agentName)) continue;
			seen.id.add(id);
			seen.agentName.add(agentName);
			recipients.push({ id: Number(row[2]), agentName: row[4] ?? "" });
		}
		return recipients;
	}

	async #sendPasscode(recipient: ParticipatedEntry): Promise<void> {
		if (typeof this.#passcode !== "string" || !this.#passcode.length) return;
		const i18n = this.#instances.i18n;
		const key = String(recipient.agentName).toLocaleLowerCase();
		if (this.#sentPasscode.has(key)) return;
		try {
			const opt = {
				protect_content: true,
				link_preview_options: { is_disabled: true },
				reply_markup: {
					inline_keyboard: [
						[
							{
								text: i18n.translate(i18n.resolveLocale(this.getLanguageCode(recipient.id)), "passcode.copy_button"),
								copy_text: { text: this.#passcode },
							},
						],
					],
				},
			};
			const res = await this.#instances.telegram?.methods?.sendMessage(
				recipient.id,
				i18n.translate(i18n.resolveLocale(this.getLanguageCode(recipient.id)), "passcode.message", {
					title: escapeHtml(this.#details?.title ?? ""),
				}),
				opt
			);
			if (res?.ok && res.result) {
				this.#sentPasscode.set(key, { id: recipient.id, message_id: res.result.message_id });
				this.#instances.events?.scheduleSave();
			}
		} catch (e) {
			console.error(e);
		}
	}

	async broadcastPasscode(): Promise<void> {
		if (typeof this.#passcode !== "string" || !this.#passcode.length) return;
		this.#userStatusCache.clear();
		const recipients = await this.getPasscodeRecipients();
		for (const recipient of recipients) await this.#sendPasscode(recipient);
	}

	async #maybeSendPasscode(values: SubmitEntryPayload, row: SheetCellValue[]): Promise<void> {
		try {
			const end = this.#details?.restockTime;
			if (!end) return;
			// Only after the restock window has started (event ended but not yet destroyed).
			if (Date.now() < new Date(end).getTime()) return;
			if (typeof this.#passcode !== "string" || !this.#passcode.length) return;
			if (!this.#rowQualifiesForPasscode(row)) return;
			// Non-numeric ids are HTTP (uuid) users; they pull the passcode via the GET
			// endpoint instead of receiving a (invalid) Telegram push.
			if (typeof values.id !== "number" || !Number.isInteger(values.id)) return;
			void this.#sendPasscode({ id: values.id, agentName: values.agentName });
		} catch (e) {
			console.error(e);
		}
	}

	async getUserStatus(id: number | string): Promise<EventUserStatus> {
		const none: EventUserStatus = { agentName: null, agentFaction: null, checkedIn: false, qualifies: false, apGained: null };
		await this.initSync();
		if (!this.#opt.sheetID) return none;
		const target = String(id).trim();
		if (!target.length) return none;
		let result: EventUserStatus | undefined;
		const cached = this.#userStatusCache.get(target);
		if (cached) {
			result = cached;
		} else {
			const token = await this.#instances.google.getServiceAccountToken();
			const rows = await getRange(token, this.#opt.sheetID, "'Data'!A:O");
			rows.splice(0, 1);
			for (const row of rows) {
				const rowId = String(row[2] ?? "").trim();
				if (rowId !== target) continue;
				const checkedIn = row[0] === "TRUE" || row[0] === "true";
				const j = row[9];
				const k = row[10];
				const qualifies = this.#rowQualifiesForPasscode(row);
				const apGained =
					j === "" || j == null || k === "" || k == null || Number.isNaN(Number(k)) || Number.isNaN(Number(j))
						? null
						: Number(k) - Number(j);
				result = {
					agentName: String(row[4] ?? ""),
					agentFaction: String(row[5] ?? ""),
					checkedIn,
					qualifies,
					apGained,
				};
				this.#userStatusCache.set(target, result);
				break;
			}
		}
		if (result) {
			if (
				result.qualifies &&
				typeof this.#passcode === "string" &&
				this.#passcode.length &&
				this.#details?.restockEndTime &&
				Date.now() >= new Date(this.#details.restockTime).getTime()
			) {
				return { ...result, passcode: this.#passcode };
			}
			return result;
		}
		return none;
	}

	// Exports
	exportSaveData(): EventSaveData {
		return {
			...this.#opt,
			details: this.#details,
			users: Object.fromEntries(this.#userMap.entries()),
			qrcodes: Object.fromEntries(this.#sentCheckinQrCode.entries()),
			passcode: this.#passcode,
			sentPasscode: Object.fromEntries(this.#sentPasscode.entries()),
			messages: Object.fromEntries([...this.#messages.entries()].map(([chat_id, set]) => [chat_id, [...set]])),
		};
	}
}


const DEFAULT_STAT_KEYS: string[] = [
	"Time Span",
	"Agent Name",
	"Agent Faction",
	"Date (yyyy-mm-dd)",
	"Time (hh:mm:ss)",
	"Level",
	"Lifetime AP",
	"Current AP",
	"Distance Walked",
];

const MAX_STAT_INPUT_BYTES = 64 * 1024;
const MAX_STAT_COLUMNS = 256;

export function parseStatBlock(string: string, knownKeys: readonly string[] = DEFAULT_STAT_KEYS): ParseStatResult {
	const output: ParsedStatValues = Object.create(null) as ParsedStatValues;
	const raw = String(string);
	if (Buffer.byteLength(raw, "utf-8") > MAX_STAT_INPUT_BYTES) return { ok: false, error: "Invalid" };
	if (raw.includes("\t")) {
		const [keyStr = "", valueStr] = raw.split("\n");
		if (!valueStr) return { ok: false, error: "Invalid" };
		const keys = keyStr.split("\t").filter((key) => key !== "");
		const values = valueStr.split("\t").filter((value) => value !== "");
		if (keys.length > MAX_STAT_COLUMNS || keys.length !== values.length) return { ok: false, error: "Invalid" };
		keys.forEach((key, i) => {
			const normalizedKey = key.split(" ").join("");
			const rawVal = values[i] ?? "";
			const normalizedValue = Number.isNaN(Number(rawVal)) ? rawVal.split(" ").join("") : Number(rawVal);
			output[normalizedKey] = normalizedValue;
		});
	} else {
		const valueSearch = ["ALL TIME"];
		const proccessString = (input: string, array: readonly string[]): string => {
			return array.reduce((str, value) => str.replace(value, value.split(" ").join("")), input);
		};
		const [keysRaw = "", valuesRaw] = raw.split("\n");
		if (!valuesRaw) return { ok: false, error: "Invalid" };
		const keyString = proccessString(keysRaw, knownKeys);
		const valuesString = proccessString(valuesRaw, valueSearch);
		const keysArray = keyString.split(" ");
		const valuesArray = valuesString.split(" ").map((v) => (Number.isNaN(Number(v)) ? v : Number(v)));
		for (let i = 0; i < keysArray.length; i++) {
			const k = keysArray[i];
			if (k !== undefined) {
				output[k] = valuesArray[i];
				if (k === "DistanceWalked") break;
			}
		}
	}
	if (output.TimeSpan !== "ALLTIME") return { ok: false, error: "Wrong_Value_Type" };
	return { ok: true, values: output };
}

const MAX_EVENT_HTML_BYTES = 512 * 1024;
const EVENT_FETCH_TIMEOUT_MS = 10_000;

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	const contentLengthHeader = response.headers.get("content-length");
	if (contentLengthHeader !== null) {
		const declaredLength = Number(contentLengthHeader);
		if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
			throw new RangeError(`Event response exceeds maximum allowed size of ${maxBytes} bytes.`);
		}
	}

	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text, "utf8") > maxBytes) {
			throw new RangeError(`Event response exceeds maximum allowed size of ${maxBytes} bytes.`);
		}
		return text;
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel();
				throw new RangeError(`Event response exceeds maximum allowed size of ${maxBytes} bytes.`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const merged = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8").decode(merged);
}

export async function retrieveEventData(eventID: number | null): Promise<EventDetails> {
	const fevgamesResponse = await fetch(`https://fevgames.net/ifs/event/?e=${eventID}`, {
		signal: AbortSignal.timeout(EVENT_FETCH_TIMEOUT_MS),
	});
	if (!fevgamesResponse.ok) {
		throw new Error(`Failed to fetch event data: HTTP ${fevgamesResponse.status} ${fevgamesResponse.statusText}`);
	}
	const fevgamesData = await readBoundedText(fevgamesResponse, MAX_EVENT_HTML_BYTES);
	const dom = new JSDOM(fevgamesData);
	const doc = dom.window.document;
	const details = doc.querySelector("div#listing");
	const title = details?.querySelector("h2")?.textContent ?? "";
	let eventDateTime: Date | null = null;
	details?.querySelectorAll("span.info").forEach((el) => {
		const text = el.textContent ?? "";
		const match = text.match(/document\.write\(jQuery\.format\.prettyDate\('([^']+)'\)\);/);
		if (match?.[1]) {
			const dateString = match[1];
			const dateObj = new Date(dateString);
			eventDateTime = new Date(dateObj.getTime() - (dateObj.getTime() % (24 * 60 * 60 * 1000)) + dateObj.getTimezoneOffset() * 60 * 1000);
		}
	});

	const timeChildren = details?.querySelector("div.portalDetails")?.children;
	const getChildText = (idx: number): string => timeChildren?.item(idx)?.textContent ?? "";
	const handleTime = (timeString: string): Date => {
		const lower = String(timeString).toLocaleLowerCase();
		const isPm = lower.includes("pm");
		const [time = "0:0"] = lower.split(" ");
		const [hours = 0, minutes = 0] = time.split(":").map(Number);
		let adjustedHours = hours;
		if (isPm && hours < 12) adjustedHours += 12;
		else if (!isPm && hours === 12) adjustedHours = 0;
		const result = new Date(eventDateTime ?? 0);
		result.setHours(adjustedHours, minutes, 0, 0);
		return result;
	};
	const timezone = getChildText(2).split(" ").join("");
	const passcodeStartTime = handleTime(getChildText(4).trim());
	const mediaEndTime = handleTime(getChildText(6).trim());
	const restockTime = handleTime(getChildText(8).trim());
	const restockEndTime = handleTime(getChildText(10).trim());
	const passcodeEndTime = handleTime(getChildText(12).trim());
	const leaders = details?.querySelector("td.h3")?.parentElement?.nextElementSibling ?? null;
	const leadersENLObj = leaders?.querySelector("a.enl") ?? null;
	const enlHref = leadersENLObj?.getAttribute("href") ?? "";
	const enlUsername = enlHref.includes("t.me") ? (enlHref.split("/").pop()?.trim().toLocaleLowerCase() || null) : null;
	const leaderEnl = {
		name: leadersENLObj?.textContent ?? "",
		username: enlUsername,
		id: null,
	};
	const leadersRESObj = leaders?.querySelector("a.res") ?? null;
	const resHref = leadersRESObj?.getAttribute("href") ?? "";
	const resUsername = resHref.includes("t.me") ? (resHref.split("/").pop()?.trim().toLocaleLowerCase() || null) : null;
	const leaderRes = {
		name: leadersRESObj?.textContent ?? "",
		username: resUsername,
		id: null,
	};
	const [baseIntel, baseGoogle, restockIntel, restockGoogle, channel] = Array.from(details?.querySelectorAll("a[target='_blank']") ?? []).map(
		(el) => el.getAttribute("href") ?? null
	);
	return {
		eventDateTime,
		title,
		timezone,
		passcodeStartTime,
		mediaEndTime,
		restockTime,
		restockEndTime,
		passcodeEndTime,
		leaderEnl,
		leaderRes,
		baseIntel: baseIntel ?? null,
		baseGoogle: baseGoogle ?? null,
		restockIntel: restockIntel ?? null,
		restockGoogle: restockGoogle ?? null,
		channel: channel ?? null,
	};
}

export default EventHandlers;
