import { classes } from "../helpers/index.ts";
import EventHandlers from "./handle.ts";
import { escapeHtml } from "../telegram/methods.ts";
import type {
	AppInstances,
	EventAppLike,
	EventInitOptions,
	EventSaveData,
	ParticipatedEntry,
	UserInfo,
} from "../types.ts";

const { DBUtils } = classes;

class EventApp implements EventAppLike {
	readonly #instances: AppInstances;
	readonly #db = new DBUtils("events");
	readonly #events = new Map<number, EventHandlers>();
	readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
	readonly #reminderTimers = new Map<number, ReturnType<typeof setTimeout>>();
	#inited: Array<(value: boolean) => void> | true = [];
	#timeout: ReturnType<typeof setTimeout> | undefined;

	constructor(instances: AppInstances) {
		this.#instances = instances;
		this.#instances.onclose.push(this.#clearAllTimers.bind(this));
		this.#instances.onclose.push(this.#writeNow.bind(this));
		void this.#initOnStart();
	}

	async #initOnStart(): Promise<void> {
		const savedEvents = await this.#db.get<Record<string, EventInitOptions>>("");
		if (savedEvents) {
			for (const eventIDRaw in savedEvents) {
				const rawData = savedEvents[eventIDRaw];
				if (!rawData) continue;
				const evtObj = new EventHandlers(this.#instances, rawData);
				await evtObj.initSync();
				const numericId = Number(eventIDRaw);
				this.#events.set(numericId, evtObj);
				this.#scheduleDestroy(numericId);
				this.#scheduleReminder(numericId);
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

	createNewEvent(opt: EventInitOptions): EventHandlers {
		if (!opt.isTest && !opt.eventID) {
			throw new Error("Event ID is required to create a new event.");
		}
		if (!opt.isTest && opt.eventID != null && this.#events.has(opt.eventID)) {
			throw new Error(`Event with ID ${opt.eventID} already exists.`);
		}
		let eventID = opt.eventID ?? null;
		if (opt.isTest) {
			const idArr = Array.from(this.#events.values()).map((v) => v.id);
			for (let min = 1; ; min++) {
				if (!idArr.includes(min)) {
					eventID = min;
					opt.eventID = min;
					break;
				}
			}
		}
		if (eventID == null) {
			throw new Error("Event ID is required to create a new event.");
		}
		const newEvent = new EventHandlers(this.#instances, opt);
		this.#events.set(eventID, newEvent);
		this.#scheduleDestroy(eventID);
		this.#scheduleReminder(eventID);
		this.scheduleSave();
		return newEvent;
	}

	noteLeaderSight(user_info: UserInfo | null | undefined): void {
		if (!user_info?.id) return;
		const uname = String(user_info.username || "").toLocaleLowerCase();
		if (!uname) return;
		for (const eventObj of this.#events.values()) {
			try {
				const details = eventObj.details;
				if (details?.leaderEnl?.username === uname) eventObj.setLeaderID("leaderEnl", user_info.id);
				if (details?.leaderRes?.username === uname) eventObj.setLeaderID("leaderRes", user_info.id);
			} catch (e) {
				console.error(e);
			}
		}
	}

	#scheduleDestroy(eventID: number, retry = 0): void {
		this.#clearDestroy(eventID);
		const eventObj = this.#events.get(eventID);
		if (!eventObj) return;
		const details = eventObj.details;
		if (!details?.passcodeEndTime && retry === 0) {
			void eventObj.initSync().then(() => this.#scheduleDestroy(eventID, retry + 1));
			return;
		}
		const now = Date.now();
		const delayMs = Math.max(
			0,
			(details?.passcodeEndTime
				? new Date(details.passcodeEndTime.getTime() + (eventObj.isTest ? 15 * 60 * 1000 : 2 * 60 * 60 * 1000))
				: new Date(now - ((now + 24 * 60 * 60 * 1000) % (24 * 60 * 60 * 1000)))
			).getTime() - now
		);
		if (delayMs === 0) {
			void this.#destroyExpired(eventID);
			return;
		}
		const timeout = setTimeout(() => {
			this.#timers.delete(eventID);
			void this.#destroyExpired(eventID);
		}, delayMs);
		this.#timers.set(eventID, timeout);
	}

	#clearDestroy(eventID: number): void {
		const timeout = this.#timers.get(eventID);
		if (timeout) clearTimeout(timeout);
		this.#timers.delete(eventID);
	}

	#clearAllTimers(): void {
		for (const timeout of this.#timers.values()) clearTimeout(timeout);
		this.#timers.clear();
		for (const timeout of this.#reminderTimers.values()) clearTimeout(timeout);
		this.#reminderTimers.clear();
	}

	async #destroyExpired(eventID: number): Promise<void> {
		const eventObj = this.#events.get(eventID);
		if (!eventObj) return;
		const details = eventObj.details;
		const i18n = this.#instances.i18n;
		this.destroyEvent(eventID);
		if (!details) return;
		for (const leader of [details.leaderEnl, details.leaderRes]) {
			if (!leader?.id) continue;
			try {
				const text = i18n.translate(i18n.resolveLocale(eventObj.getLanguageCode(leader.id)), "event.ended", {
					title: escapeHtml(details.title),
				});
				await this.#instances.telegram?.methods?.sendMessage(leader.id, text);
			} catch (e) {
				console.error(e);
			}
		}
	}

	#scheduleReminder(eventID: number, retry = 0): void {
		this.#clearReminder(eventID);
		const eventObj = this.#events.get(eventID);
		if (!eventObj) return;
		const details = eventObj.details;
		if (!details?.restockTime && retry === 0) {
			void eventObj.initSync().then(() => this.#scheduleReminder(eventID, retry + 1));
			return;
		}
		if (!details?.restockTime) return;
		const now = Date.now();
		const delayMs = new Date(details.restockTime).getTime() - now;
		if (delayMs < 0) return;
		if (delayMs === 0) {
			void this.#broadcastReminder(eventID);
			return;
		}
		const timeout = setTimeout(() => {
			this.#reminderTimers.delete(eventID);
			void this.#broadcastReminder(eventID);
		}, delayMs);
		this.#reminderTimers.set(eventID, timeout);
	}

	#clearReminder(eventID: number): void {
		const timeout = this.#reminderTimers.get(eventID);
		if (timeout) clearTimeout(timeout);
		this.#reminderTimers.delete(eventID);
	}

	async #broadcastReminder(eventID: number): Promise<void> {
		const eventObj = this.#events.get(eventID);
		if (!eventObj) return;
		const i18n = this.#instances.i18n;
		const { noEndStat, notMeeting } = await eventObj.getReminderRecipients();
		const title = escapeHtml(eventObj.details?.title ?? "");
		const sendTo = async (recipients: ParticipatedEntry[], key: string): Promise<void> => {
			await Promise.all(
				recipients.map(async (userObj) => {
					try {
						const locale = i18n.resolveLocale(eventObj.getLanguageCode(userObj.id));
						const text = i18n.translate(locale, key, { title });
						const res = await this.#instances.telegram?.methods?.sendMessage(userObj.id, text);
						if (res?.ok && res.result) eventObj.noteMessage(userObj.id, res.result.message_id);
					} catch (e) {
						console.error(e);
					}
				})
			);
		};
		if (noEndStat.length) await sendTo(noEndStat, "reminder.no_end_stat");
		if (notMeeting.length) await sendTo(notMeeting, "reminder.below_ap");
		await eventObj.broadcastPasscode();
	}

	getLeaderEvents(username: string): EventHandlers[] {
		const target = username.trim().toLocaleLowerCase();
		if (!target) return [];
		const events: EventHandlers[] = [];
		for (const eventObj of this.#events.values()) {
			const details = eventObj.details;
			const enlUsername = details?.leaderEnl?.username?.trim().toLocaleLowerCase();
			const resUsername = details?.leaderRes?.username?.trim().toLocaleLowerCase();
			if ((enlUsername && enlUsername === target) || (resUsername && resUsername === target)) {
				events.push(eventObj);
			}
		}
		return events;
	}

	getCurrentEvent(): EventHandlers[] {
		const now = new Date();
		const events: EventHandlers[] = [];
		for (const eventObj of this.#events.values()) {
			const details = eventObj.details;
			if (
				eventObj.sheetID &&
				details &&
				now > new Date(details.passcodeStartTime.getTime() - (eventObj.isTest ? 0 : 60 * 60 * 1000)) &&
				now < new Date(details.passcodeEndTime.getTime() + (eventObj.isTest ? 15 * 60 * 1000 : 2 * 60 * 60 * 1000))
			) {
				events.push(eventObj);
			}
		}
		return events;
	}

	getEvent(eventID: number | string): EventHandlers | null {
		return this.#events.get(Number(eventID)) ?? null;
	}

	destroyEvent(eventID: number): void {
		this.#clearDestroy(eventID);
		const eventObj = this.#events.get(eventID);
		if (eventObj) {
			this.#events.delete(eventID);
			this.scheduleSave();
			void this.#deleteEventMessages(eventObj);
		}
	}

	async #deleteEventMessages(eventObj: EventHandlers): Promise<void> {
		const groups = eventObj.collectMessageDeletions();
		for (const group of groups) {
			try {
				await this.#instances.telegram?.methods?.deleteMessages(group.chat_id, group.message_ids);
			} catch (e) {
				console.error(e);
			}
		}
	}

	scheduleSave(): void {
		if (this.#timeout) clearTimeout(this.#timeout);
		this.#timeout = setTimeout(async () => {
			this.#timeout = undefined;
			await this.#writeNow();
		}, 15 * 1000);
	}

	async #writeNow(): Promise<void> {
		const saves: Record<number, EventSaveData> = {};
		for (const [eventID, eventObj] of this.#events.entries()) saves[eventID] = eventObj.exportSaveData();
		await this.#db.add("", saves);
	}
}

export default EventApp;
