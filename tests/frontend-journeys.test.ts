import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(repoRoot, "src", "index.html"), "utf8");
const appSourcePath = path.join(repoRoot, "web", "app.ts");
const appBundlePath = path.join(repoRoot, "src", "app.min.js");

const VALID_STAT_FIRST = "Time Span\tAgent Name\tAgent Faction\tLifetime AP\nALL TIME\tTestAgent\tEnlightened\t1000000";
const VALID_STAT_SECOND = "Time Span\tAgent Name\tAgent Faction\tLifetime AP\nALL TIME\tTestAgent\tEnlightened\t1015000";

interface QRCodeCall {
	element: HTMLElement;
	options: {
		text: string;
		width: number;
		height: number;
		colorDark: string;
		colorLight: string;
	};
}

interface FetchCall {
	url: string;
	method: string;
	credentials: RequestCredentials | undefined;
	headers: HeadersInit | undefined;
	body: string | null;
}

interface MockResponseInit {
	ok?: boolean;
	status?: number;
	json?: unknown;
	jsonThrows?: boolean;
}

type FetchHandler = (url: string, init: RequestInit) => MockResponseInit | Promise<MockResponseInit>;

interface FrontendAppInstance {
	readonly api: { readonly API_BASE: string };
	statusTimer: ReturnType<typeof setInterval> | null;
	restockTimer: ReturnType<typeof setTimeout> | null;
	statusRefresh: (() => Promise<void>) | null;
	bot_username: string;
	clearStatusTimers(): void;
	renderSubmit(event: { id?: number | string | null; title?: string; restockTime?: string | null }): void;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function jsonResponse(init: MockResponseInit): Response {
	const status = init.status ?? (init.ok === false ? 500 : 200);
	const ok = init.ok ?? (status >= 200 && status < 300);
	return {
		ok,
		status,
		async json(): Promise<unknown> {
			if (init.jsonThrows) throw new SyntaxError("Unexpected end of JSON input");
			return init.json ?? {};
		},
	} as Response;
}

async function flushAsync(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

function setGlobalProperty(name: string, value: unknown): () => void {
	const target = globalThis as Record<string, unknown>;
	const hadOwn = Object.hasOwn(target, name);
	const prevDescriptor = Object.getOwnPropertyDescriptor(target, name);
	Object.defineProperty(target, name, {
		value,
		configurable: true,
		writable: true,
		enumerable: prevDescriptor?.enumerable ?? true,
	});
	return () => {
		if (hadOwn && prevDescriptor) {
			Object.defineProperty(target, name, prevDescriptor);
		} else {
			delete target[name];
		}
	};
}

interface MountOptions {
	url?: string;
	ifsApiBase?: string;
	modulePath?: string;
	fetchHandler: FetchHandler;
	clipboardReadText?: (() => Promise<string>) | null;
	clipboardWriteText?: (text: string) => Promise<void>;
	promptImpl?: (message?: string) => string | null;
	bootOnDomContentLoaded?: boolean;
}

interface MountedFrontend {
	dom: JSDOM;
	document: Document;
	app: FrontendAppInstance;
	fetchCalls: FetchCall[];
	qrCalls: QRCodeCall[];
	consoleErrors: unknown[];
	clipboardWrites: string[];
	promptMessages: string[];
	setClipboardText: (next: string | (() => Promise<string>)) => void;
	setVisibilityState: (state: "visible" | "hidden") => void;
}

function isFrontendAppInstance(value: unknown): value is FrontendAppInstance {
	return (
		typeof value === "object" &&
		value !== null &&
		"api" in value &&
		"clearStatusTimers" in value &&
		typeof (value as { clearStatusTimers?: unknown }).clearStatusTimers === "function"
	);
}

async function mountFrontend(t: TestContext, options: MountOptions): Promise<MountedFrontend> {
	const dom = new JSDOM(indexHtml, {
		url: options.url ?? "https://ifshk-checkin-helper.pages.dev/",
		pretendToBeVisual: true,
	});

	if (options.ifsApiBase !== undefined) {
		Object.defineProperty(dom.window, "IFS_API_BASE", {
			value: options.ifsApiBase,
			configurable: true,
			writable: true,
		});
	}

	const promptMessages: string[] = [];
	const promptFn =
		options.promptImpl ??
		((message?: string) => {
			promptMessages.push(message ?? "");
			return null;
		});
	Object.defineProperty(dom.window, "prompt", {
		value: (message?: string) => {
			promptMessages.push(message ?? "");
			return promptFn(message);
		},
		configurable: true,
		writable: true,
	});

	const clipboardWrites: string[] = [];
	let currentClipboardReader: (() => Promise<string>) | null =
		options.clipboardReadText === undefined ? async () => "" : options.clipboardReadText;
	const clipboardWriter =
		options.clipboardWriteText ??
		(async (text: string) => {
			clipboardWrites.push(text);
		});

	const clipboardObj: {
		readText?: () => Promise<string>;
		writeText: (text: string) => Promise<void>;
	} = {
		writeText: async (text: string) => {
			clipboardWrites.push(text);
			await clipboardWriter(text);
		},
	};
	if (currentClipboardReader !== null) {
		clipboardObj.readText = async () => {
			if (!currentClipboardReader) throw new Error("Clipboard read unavailable");
			return currentClipboardReader();
		};
	}

	Object.defineProperty(dom.window.navigator, "clipboard", {
		value: clipboardObj,
		configurable: true,
		writable: true,
	});

	let visibilityState: "visible" | "hidden" = "visible";
	Object.defineProperty(dom.window.document, "visibilityState", {
		get: () => visibilityState,
		configurable: true,
	});

	const fetchCalls: FetchCall[] = [];
	const mockFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const body = typeof init.body === "string" ? init.body : null;
		fetchCalls.push({
			url,
			method: init.method ?? "GET",
			credentials: init.credentials,
			headers: init.headers,
			body,
		});
		const responseInit = await options.fetchHandler(url, init);
		return jsonResponse(responseInit);
	};

	const qrCalls: QRCodeCall[] = [];
	class MockQRCode {
		constructor(element: HTMLElement, qrOptions: QRCodeCall["options"]) {
			qrCalls.push({ element, options: qrOptions });
			const marker = dom.window.document.createElement("canvas");
			marker.dataset.qrText = qrOptions.text;
			element.appendChild(marker);
		}
	}

	const consoleErrors: unknown[] = [];
	const origConsoleError = console.error;
	console.error = (...args: unknown[]) => {
		consoleErrors.push(args);
	};

	const restores: Array<() => void> = [
		setGlobalProperty("window", dom.window),
		setGlobalProperty("document", dom.window.document),
		setGlobalProperty("location", dom.window.location),
		setGlobalProperty("navigator", dom.window.navigator),
		setGlobalProperty("fetch", mockFetch),
		setGlobalProperty("QRCode", MockQRCode),
	];

	let appRef: FrontendAppInstance | null = null;
	t.after(() => {
		appRef?.clearStatusTimers();
		console.error = origConsoleError;
		for (let i = restores.length - 1; i >= 0; i -= 1) {
			restores[i]?.();
		}
		dom.window.close();
	});

	const modulePath = options.modulePath ?? appSourcePath;
	const importModule = async (): Promise<FrontendAppInstance> => {
		const cacheBust = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const mod: unknown = await import(`${pathToFileURL(modulePath).href}?journey=${cacheBust}`);
		assert.ok(typeof mod === "object" && mod !== null && "default" in mod, "Expected default export from frontend module");
		const instance = (mod as { default: unknown }).default;
		assert.ok(isFrontendAppInstance(instance), "Expected default export to be an App instance");
		appRef = instance;
		return instance;
	};

	let app: FrontendAppInstance;
	if (options.bootOnDomContentLoaded) {
		const booted = createDeferred<FrontendAppInstance>();
		dom.window.document.addEventListener(
			"DOMContentLoaded",
			() => {
				void importModule().then(booted.resolve, booted.reject);
			},
			{ once: true }
		);
		dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
		app = await booted.promise;
	} else {
		app = await importModule();
	}

	return {
		dom,
		document: dom.window.document,
		app,
		fetchCalls,
		qrCalls,
		consoleErrors,
		clipboardWrites,
		promptMessages,
		setClipboardText(next) {
			currentClipboardReader = typeof next === "function" ? next : async () => next;
		},
		setVisibilityState(state) {
			visibilityState = state;
		},
	};
}

test("1. User-visible rendering: loading screen, empty state, operational error, and retry recovery", async (t) => {
	const eventsGate = createDeferred<MockResponseInit>();
	let eventsAttempt = 0;

	const env = await mountFrontend(t, {
		fetchHandler: async (url) => {
			if (url === "/api/bot") {
				return { ok: true, status: 200, json: { ok: true, username: "IFSHKCustomBot" } };
			}
			if (url === "/api/events") {
				eventsAttempt += 1;
				if (eventsAttempt === 1) return eventsGate.promise;
				if (eventsAttempt === 2) return { ok: true, status: 200, json: { ok: true, events: [] } };
				return { ok: true, status: 200, json: { ok: true, events: [{ id: 10, title: "IFS Kowloon" }] } };
			}
			if (url === "/api/events/10/status") {
				return { ok: true, status: 200, json: { ok: true, checkedIn: false, agentName: null, agentFaction: null } };
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	// While /api/events is in flight, loading screen is visible
	await flushAsync();
	assert.equal(env.document.querySelector(".screen")?.getAttribute("role"), "status");
	assert.equal(env.document.querySelector(".screen")?.getAttribute("aria-live"), "polite");
	assert.ok(env.document.querySelector(".spinner"), "Expected loading spinner");
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "請稍候...");

	// Resolve 1st attempt with HTTP 500 -> operational error with retry button
	eventsGate.resolve({ ok: false, status: 500, json: { ok: false, error: "db_down" } });
	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "無法取得活動資訊");
	assert.equal(env.document.querySelector(".screen-subtitle")?.textContent, "請稍後再試");
	const retryAfterError = env.document.querySelector<HTMLButtonElement>("#retryBtn");
	assert.ok(retryAfterError, "Expected #retryBtn on operational error");
	assert.equal(retryAfterError.textContent, "重試");

	// Click retry -> 2nd attempt returns empty list -> empty state with retry button
	retryAfterError.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "目前沒有活動進行中");
	assert.equal(env.document.querySelector(".screen-subtitle")?.textContent, "請稍後再試");
	const retryAfterEmpty = env.document.querySelector<HTMLButtonElement>("#retryBtn");
	assert.ok(retryAfterEmpty, "Expected #retryBtn on empty event list");

	// Click retry -> 3rd attempt returns single event -> auto-selects and renders submit screen
	retryAfterEmpty.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "IFS Kowloon");
	assert.equal(env.document.querySelector<HTMLButtonElement>("#submitBtn")?.textContent, "提交數據");
	assert.equal(env.app.bot_username, "IFSHKCustomBot");
});

test("2. Multi-event selector, event switching, and invalid event fallback", async (t) => {
	const statusByEvent: Record<string, MockResponseInit> = {
		"101": {
			ok: true,
			status: 200,
			json: {
				ok: true,
				agentName: "EnlAgent",
				agentFaction: "Enlightened",
				checkedIn: false,
				qualifies: false,
				apGained: null,
			},
		},
		"202": {
			ok: true,
			status: 200,
			json: {
				ok: true,
				agentName: "ResAgent",
				agentFaction: "Resistance",
				checkedIn: true,
				qualifies: true,
				apGained: 18000,
				passcode: "IFS2026PASS",
			},
		},
	};

	const env = await mountFrontend(t, {
		fetchHandler: async (url) => {
			if (url === "/api/bot") {
				return { ok: true, status: 200, json: { ok: true, username: "MultiEventBot" } };
			}
			if (url === "/api/events") {
				return {
					ok: true,
					status: 200,
					json: {
						ok: true,
						events: [
							{ id: 101, title: "IFS Central" },
							{ id: 202 },
						],
					},
				};
			}
			const match = /^\/api\/events\/([^/]+)\/status$/.exec(url);
			const matchedStatus = match?.[1] ? statusByEvent[match[1]] : undefined;
			if (matchedStatus) {
				return matchedStatus;
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "選擇活動");
	const choices = Array.from(env.document.querySelectorAll<HTMLButtonElement>(".event-choice"));
	assert.equal(choices.length, 2);
	assert.equal(choices[0]?.dataset.eventId, "101");
	assert.equal(choices[0]?.textContent, "IFS Central");
	assert.equal(choices[1]?.dataset.eventId, "202");
	assert.equal(choices[1]?.textContent, "活動 202");

	// Pick first event (Enlightened, not checked in -> QR button + 5s polling timer)
	choices[0]?.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "IFS Central");
	assert.ok(env.document.body.classList.contains("faction-enlightened"));
	assert.ok(env.app.statusTimer !== null, "Expected 5s status polling timer for un-checked-in agent");

	// Open QR overlay on event 101
	env.document.querySelector<HTMLButtonElement>(".qr-button")?.click();
	assert.ok(env.document.querySelector("#qrOverlay"), "Expected QR overlay to open");
	assert.equal(env.qrCalls.length, 1);
	assert.equal(env.qrCalls[0]?.options.text, "https://t.me/MultiEventBot?start=checkin-101-EnlAgent");
	assert.equal(env.qrCalls[0]?.options.colorDark, "#19c37d");

	// Switch directly to event 202 -> closes QR overlay, clears old timer, updates title/faction/status
	env.app.renderSubmit({ id: 202 });
	await flushAsync();
	assert.equal(env.document.querySelector("#qrOverlay"), null, "Expected QR overlay to close on event switch");
	assert.equal(env.app.statusTimer, null, "Expected statusTimer cleared for checked-in event 202");
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "提交活動數據");
	assert.ok(env.document.body.classList.contains("faction-resistance"));
	assert.ok(!env.document.body.classList.contains("faction-enlightened"));
	assert.equal(env.document.querySelector(".status-checkin")?.textContent, "✅ 已簽到");
	assert.ok(env.document.querySelector(".qualification")?.classList.contains("qualification-met"));
	assert.match(env.document.querySelector(".qualification")?.textContent ?? "", /已達成 IFS 參與要求/);
	assert.match(env.document.querySelector(".qualification")?.textContent ?? "", /AP 增加：18000/);
	assert.equal(env.document.querySelector(".passcode-label")?.textContent, "感謝參與！");
	assert.equal(env.document.querySelector<HTMLButtonElement>(".passcode-button")?.textContent, "複製 Passcode");

	// Passing an event without an id renders operational error
	env.app.renderSubmit({ id: null, title: "Broken" });
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "活動資訊錯誤");
	assert.ok(env.document.querySelector("#retryBtn"), "Expected retry button for invalid event");
});

test("3. QR code deep-link encoding, faction colors, close button, and /api/bot fallback", async (t) => {
	let activeStatus = {
		ok: true,
		agentName: "Agent Alpha+1",
		agentFaction: "Resistance",
		checkedIn: false,
		qualifies: false,
		apGained: null,
	};

	const env = await mountFrontend(t, {
		fetchHandler: async (url) => {
			if (url === "/api/bot") {
				return { ok: false, status: 500, json: { ok: false, error: "bot_error" } };
			}
			if (url === "/api/events") {
				return { ok: true, status: 200, json: { ok: true, events: [{ id: "hk 2026", title: "IFS HK" }] } };
			}
			if (url === "/api/events/hk%202026/status") {
				return { ok: true, status: 200, json: activeStatus };
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	// /api/bot failure falls back to HKFirstSaturdayBot without blocking event load
	assert.equal(env.app.bot_username, "HKFirstSaturdayBot");
	assert.ok(env.consoleErrors.length >= 1, "Expected console.error logged on /api/bot failure");

	const qrBtn = env.document.querySelector<HTMLButtonElement>(".qr-button");
	assert.ok(qrBtn, "Expected QR button");
	assert.equal(qrBtn.textContent, "顯示簽到 QR Code");
	qrBtn.click();

	const overlay = env.document.querySelector("#qrOverlay");
	const closeBtn = env.document.querySelector<HTMLButtonElement>(".qr-close");
	assert.ok(overlay, "Expected #qrOverlay");
	assert.equal(closeBtn?.getAttribute("aria-label"), "關閉 QR code");
	assert.equal(env.qrCalls.length, 1);
	assert.equal(
		env.qrCalls[0]?.options.text,
		"https://t.me/HKFirstSaturdayBot?start=checkin-hk%202026-Agent%20Alpha%2B1"
	);
	assert.equal(env.qrCalls[0]?.options.colorDark, "#0b5a7a");
	assert.equal(env.qrCalls[0]?.options.colorLight, "#ffffff");
	assert.equal(env.qrCalls[0]?.options.width, 280);
	assert.equal(env.qrCalls[0]?.options.height, 280);

	// Close QR overlay via .qr-close
	closeBtn?.click();
	assert.equal(env.document.querySelector("#qrOverlay"), null);

	// Unknown faction falls back to #111111
	activeStatus = { ...activeStatus, agentFaction: "Machina" };
	env.dom.window.dispatchEvent(new env.dom.window.Event("focus"));
	await flushAsync();
	env.document.querySelector<HTMLButtonElement>(".qr-button")?.click();
	assert.equal(env.qrCalls.length, 2);
	assert.equal(env.qrCalls[1]?.options.colorDark, "#111111");
});

test("4. Submit interactions: in-flight busy state, validation errors, server/network errors, prompt fallback, and retry recovery", async (t) => {
	const submitGate = createDeferred<MockResponseInit>();
	let submitAttempt = 0;

	const env = await mountFrontend(t, {
		clipboardReadText: async () => "",
		fetchHandler: async (url) => {
			if (url === "/api/bot") return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
			if (url === "/api/events") return { ok: true, status: 200, json: { ok: true, events: [{ id: 1, title: "IFS TST" }] } };
			if (url === "/api/events/1/status") {
				return {
					ok: true,
					status: 200,
					json: {
						ok: true,
						agentName: submitAttempt >= 3 ? "TestAgent" : null,
						agentFaction: submitAttempt >= 3 ? "Enlightened" : null,
						checkedIn: false,
						qualifies: false,
						apGained: null,
					},
				};
			}
			if (url === "/api/events/1/submit") {
				submitAttempt += 1;
				if (submitAttempt === 1) return submitGate.promise;
				if (submitAttempt === 2) return Promise.reject(new TypeError("Network offline"));
				return { ok: true, status: 200, json: { ok: true, result: { accepted: true } } };
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	const submitBtn = env.document.querySelector<HTMLButtonElement>("#submitBtn");
	assert.ok(submitBtn, "Expected #submitBtn");

	// Empty stat -> validation error
	env.setClipboardText("   ");
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, "提交失敗：沒有數據");
	assert.equal(submitBtn.disabled, false);
	assert.equal(submitBtn.textContent, "提交數據");

	// Single-line stat -> format error
	env.setClipboardText("Agent Name\tAP");
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, "提交失敗：數據格式錯誤");

	// Mismatched column count -> format error
	env.setClipboardText("Agent Name\tAP\tFaction\nTestAgent\t1000");
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, "提交失敗：數據格式錯誤");

	// Valid stat -> enters in-flight busy state (disabled + "提交中...") and clears previous #error
	env.setClipboardText(VALID_STAT_FIRST);
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error"), null, "Expected previous #error removed on new submit");
	assert.equal(submitBtn.disabled, true, "Expected submit button disabled while request is in flight");
	assert.equal(submitBtn.textContent, "提交中...");

	// Resolve 1st server attempt with server error string -> displays error and re-enables button
	submitGate.resolve({ ok: false, status: 400, json: { ok: false, error: "請提交 ALL TIME 數據" } });
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, "請提交 ALL TIME 數據");
	assert.equal(submitBtn.disabled, false);
	assert.equal(submitBtn.textContent, "提交數據");

	// 2nd server attempt rejects with network error -> displays generic "提交失敗" and re-enables
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, "提交失敗");
	assert.equal(submitBtn.disabled, false);
	assert.equal(submitBtn.textContent, "提交數據");

	// 3rd server attempt succeeds -> removes #error and refreshes status (QR button now appears)
	submitBtn.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error"), null);
	assert.equal(submitBtn.disabled, false);
	assert.equal(submitBtn.textContent, "提交數據");
	assert.ok(env.document.querySelector(".qr-button"), "Expected QR button after successful 1st stat submit");
});

test("5. window.prompt fallback when navigator.clipboard.readText is unavailable", async (t) => {
	let submittedBody: string | null = null;

	const env = await mountFrontend(t, {
		clipboardReadText: null,
		promptImpl: () => VALID_STAT_FIRST,
		fetchHandler: async (url, init) => {
			if (url === "/api/bot") return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
			if (url === "/api/events") return { ok: true, status: 200, json: { ok: true, events: [{ id: 7, title: "IFS Prompt" }] } };
			if (url === "/api/events/7/status") {
				return { ok: true, status: 200, json: { ok: true, agentName: null, agentFaction: null, checkedIn: false } };
			}
			if (url === "/api/events/7/submit") {
				submittedBody = typeof init.body === "string" ? init.body : null;
				return { ok: true, status: 200, json: { ok: true, result: { accepted: true } } };
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	env.document.querySelector<HTMLButtonElement>("#submitBtn")?.click();
	await flushAsync();

	assert.ok(env.promptMessages.includes("請貼上數據："), "Expected window.prompt fallback prompt message");
	assert.equal(submittedBody, JSON.stringify({ stat: VALID_STAT_FIRST }));
});

test("6. Full end-to-end journey from DOMContentLoaded through 1st stat, 5s polling, check-in, 2nd stat, restock polling, and passcode copy", async (t) => {
	const baseNow = Date.parse("2026-12-05T06:00:00.000Z");
	const restockAtIso = "2026-12-05T06:01:00.000Z"; // 60 seconds after baseNow
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: baseNow });

	let phase: "unsubmitted" | "first_submitted" | "checked_in" | "second_not_qualified" | "qualified" | "restock_ready" =
		"unsubmitted";
	let statusPollCount = 0;
	let failNextClipboardWrite = false;

	const env = await mountFrontend(t, {
		bootOnDomContentLoaded: true,
		clipboardReadText: async () => VALID_STAT_FIRST,
		clipboardWriteText: async () => {
			if (failNextClipboardWrite) throw new Error("Clipboard permission denied");
		},
		fetchHandler: async (url) => {
			if (url === "/api/bot") {
				return { ok: true, status: 200, json: { ok: true, username: "IFSHKJourneyBot" } };
			}
			if (url === "/api/events") {
				return {
					ok: true,
					status: 200,
					json: { ok: true, events: [{ id: 42, title: "IFS Dec 2026", restockTime: restockAtIso }] },
				};
			}
			if (url === "/api/events/42/submit") {
				if (phase === "unsubmitted") {
					phase = "first_submitted";
				} else if (phase === "checked_in") {
					phase = "second_not_qualified";
				} else if (phase === "second_not_qualified") {
					phase = "qualified";
				}
				return { ok: true, status: 200, json: { ok: true, result: { accepted: true } } };
			}
			if (url === "/api/events/42/status") {
				statusPollCount += 1;
				switch (phase) {
					case "unsubmitted":
						return {
							ok: true,
							status: 200,
							json: { ok: true, result: { agentName: null, agentFaction: null, checkedIn: false, qualifies: false, apGained: null } },
						};
					case "first_submitted":
						return {
							ok: true,
							status: 200,
							json: {
								ok: true,
								result: { agentName: "TestAgent", agentFaction: "Enlightened", checkedIn: false, qualifies: false, apGained: null },
							},
						};
					case "checked_in":
						return {
							ok: true,
							status: 200,
							json: {
								ok: true,
								result: { agentName: "TestAgent", agentFaction: "Enlightened", checkedIn: true, qualifies: false, apGained: null },
							},
						};
					case "second_not_qualified":
						return {
							ok: true,
							status: 200,
							json: {
								ok: true,
								result: { agentName: "TestAgent", agentFaction: "Enlightened", checkedIn: true, qualifies: false, apGained: 5000 },
							},
						};
					case "qualified":
						return {
							ok: true,
							status: 200,
							json: {
								ok: true,
								result: { agentName: "TestAgent", agentFaction: "Enlightened", checkedIn: true, qualifies: true, apGained: 15000 },
							},
						};
					case "restock_ready":
						return {
							ok: true,
							status: 200,
							json: {
								ok: true,
								result: {
									agentName: "TestAgent",
									agentFaction: "Enlightened",
									checkedIn: true,
									qualifies: true,
									apGained: 15000,
									passcode: "RESTOCK2026HK",
								},
							},
						};
				}
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	// Stage 1: Initial unsubmitted state
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "IFS Dec 2026");
	assert.equal(env.document.querySelector(".qr-button"), null);
	assert.equal(env.document.querySelector(".status-checkin"), null);
	assert.equal(env.document.querySelector(".qualification"), null);

	// Stage 2: Submit 1st stat -> QR button appears and 5s status polling starts
	env.document.querySelector<HTMLButtonElement>("#submitBtn")?.click();
	await flushAsync();
	assert.ok(env.document.body.classList.contains("faction-enlightened"));
	const qrBtn = env.document.querySelector<HTMLButtonElement>(".qr-button");
	assert.ok(qrBtn, "Expected QR button after 1st stat");
	qrBtn.click();
	assert.ok(env.document.querySelector("#qrOverlay"), "Expected QR overlay open while waiting for check-in");
	assert.equal(env.qrCalls[0]?.options.text, "https://t.me/IFSHKJourneyBot?start=checkin-42-TestAgent");

	// Stage 3: Backend marks user checked-in -> 5s poll detects it, auto-closes QR overlay, shows checked-in + awaiting 2nd stat
	phase = "checked_in";
	t.mock.timers.tick(5000);
	await flushAsync();
	assert.equal(env.document.querySelector("#qrOverlay"), null, "Expected QR overlay auto-closed upon check-in");
	assert.equal(env.app.statusTimer, null, "Expected 5s statusTimer stopped upon check-in");
	assert.ok(env.app.restockTimer !== null, "Expected restockTimer scheduled upon check-in");
	assert.equal(env.document.querySelector(".status-checkin")?.textContent, "✅ 已簽到");
	assert.equal(env.document.querySelector(".qualification strong")?.textContent, "尚未達成 IFS 參與要求");
	assert.equal(env.document.querySelector(".qualification span")?.textContent, "尚未提交第二次數據");
	assert.ok(!env.document.querySelector(".qualification")?.classList.contains("qualification-met"));

	// Stage 4: Submit 2nd stat with insufficient AP -> shows AP gained but still not qualified
	env.setClipboardText(VALID_STAT_SECOND);
	env.document.querySelector<HTMLButtonElement>("#submitBtn")?.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".qualification strong")?.textContent, "尚未達成 IFS 參與要求");
	assert.equal(env.document.querySelector(".qualification span")?.textContent, "AP 增加：5000");
	assert.ok(!env.document.querySelector(".qualification")?.classList.contains("qualification-met"));

	// Stage 5: Submit updated 2nd stat -> qualified!
	env.document.querySelector<HTMLButtonElement>("#submitBtn")?.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".qualification strong")?.textContent, "已達成 IFS 參與要求");
	assert.equal(env.document.querySelector(".qualification span")?.textContent, "AP 增加：15000");
	assert.ok(env.document.querySelector(".qualification")?.classList.contains("qualification-met"));
	assert.equal(env.document.querySelector(".passcode-button"), null);

	// Stage 6: Advance to restockTime (55s remaining from 5s elapsed) -> restock timer polls, passcode still not ready -> schedules 15s fallback
	const pollsBeforeRestock = statusPollCount;
	t.mock.timers.tick(55_000);
	await flushAsync();
	assert.equal(statusPollCount, pollsBeforeRestock + 1, "Expected restock timer to fire at restockTime");
	assert.ok(env.app.restockTimer !== null, "Expected 15s follow-up restock timer when passcode not yet available");

	// Stage 7: Restock passcode arrives on next 15s poll -> renders passcode button and stops scheduling further restock timers
	phase = "restock_ready";
	t.mock.timers.tick(15_000);
	await flushAsync();
	assert.equal(env.app.restockTimer, null, "Expected restockTimer to stop once passcode is delivered");
	assert.equal(env.document.querySelector(".passcode-label")?.textContent, "感謝參與！");
	const passcodeBtn = env.document.querySelector<HTMLButtonElement>(".passcode-button");
	assert.ok(passcodeBtn, "Expected passcode copy button");
	assert.equal(passcodeBtn.textContent, "複製 Passcode");

	// Copy passcode success -> "已複製"
	passcodeBtn.click();
	await flushAsync();
	assert.ok(env.clipboardWrites.includes("RESTOCK2026HK"));
	assert.equal(passcodeBtn.textContent, "已複製");

	// Copy passcode failure -> "複製失敗"
	failNextClipboardWrite = true;
	passcodeBtn.click();
	await flushAsync();
	assert.equal(passcodeBtn.textContent, "複製失敗");
});

test("7. Status resilience: 500/network clears status, 404 re-bootstraps, and visibilitychange/focus trigger refresh", async (t) => {
	let statusMode: "ok" | "500" | "404" = "ok";
	let eventsClosed = false;
	let eventsFetchCount = 0;
	let statusFetchCount = 0;

	const env = await mountFrontend(t, {
		fetchHandler: async (url) => {
			if (url === "/api/bot") return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
			if (url === "/api/events") {
				eventsFetchCount += 1;
				return {
					ok: true,
					status: 200,
					json: { ok: true, events: eventsClosed ? [] : [{ id: 9, title: "IFS Resilience" }] },
				};
			}
			if (url === "/api/events/9/status") {
				statusFetchCount += 1;
				if (statusMode === "500") return { ok: false, status: 500, json: { ok: false, error: "boom" } };
				if (statusMode === "404") return { ok: false, status: 404, json: { ok: false, error: "event_closed" } };
				return {
					ok: true,
					status: 200,
					json: { ok: true, agentName: "Agent9", agentFaction: "Enlightened", checkedIn: false },
				};
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	assert.equal(eventsFetchCount, 1);
	assert.equal(statusFetchCount, 1);

	// visibilitychange when hidden does NOT refresh
	env.setVisibilityState("hidden");
	env.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
	await flushAsync();
	assert.equal(statusFetchCount, 1);

	// visibilitychange when visible DOES refresh
	env.setVisibilityState("visible");
	env.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
	await flushAsync();
	assert.equal(statusFetchCount, 2);

	// 404 on status refresh triggers bootstrap() (re-fetches /api/events and renders empty state when event ended)
	statusMode = "404";
	eventsClosed = true;
	env.dom.window.dispatchEvent(new env.dom.window.Event("focus"));
	await flushAsync();
	assert.equal(eventsFetchCount, 2, "Expected 404 status response to re-run bootstrap() and reload /api/events");
	assert.equal(env.document.querySelector(".screen-title")?.textContent, "目前沒有活動進行中");

	// 500 on status refresh clears timers and empties .status without crashing
	statusMode = "500";
	env.app.renderSubmit({ id: 9, title: "IFS Resilience" });
	await flushAsync();
	assert.equal(env.app.statusTimer, null);
	assert.equal(env.app.restockTimer, null);
	assert.equal(env.document.querySelector(".status")?.innerHTML, "");
});

test("8. API_BASE resolution: ?apiBase=, window.IFS_API_BASE, precedence, and unsafe scheme rejection across web/app.ts and src/app.min.js", async (t) => {
	for (const modulePath of [appSourcePath, appBundlePath]) {
		const label = path.relative(repoRoot, modulePath);

		await t.test(`${label}: default same-origin ""`, async (st) => {
			const env = await mountFrontend(st, {
				modulePath,
				url: "https://ifshk-checkin-helper.pages.dev/",
				fetchHandler: async (url) => {
					if (url.endsWith("/api/bot")) return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
					return { ok: true, status: 200, json: { ok: true, events: [] } };
				},
			});
			await flushAsync();
			assert.equal(env.app.api.API_BASE, "");
			assert.ok(env.fetchCalls.some((c) => c.url === "/api/bot"));
			assert.ok(env.fetchCalls.some((c) => c.url === "/api/events" && c.credentials === "include"));
		});

		await t.test(`${label}: ?apiBase= query override is ignored and window.IFS_API_BASE is used`, async (st) => {
			const env = await mountFrontend(st, {
				modulePath,
				url: "https://ifshk-checkin-helper.pages.dev/?apiBase=https://query.example.com/v1///",
				ifsApiBase: "https://window.example.com/v2/",
				fetchHandler: async (url) => {
					if (url.endsWith("/api/bot")) return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
					return { ok: true, status: 200, json: { ok: true, events: [] } };
				},
			});
			await flushAsync();
			assert.equal(env.app.api.API_BASE, "https://window.example.com/v2");
			assert.ok(env.fetchCalls.some((c) => c.url === "https://window.example.com/v2/api/bot"));
		});

		await t.test(`${label}: window.IFS_API_BASE used when ?apiBase is absent`, async (st) => {
			const env = await mountFrontend(st, {
				modulePath,
				url: "https://ifshk-checkin-helper.pages.dev/",
				ifsApiBase: "http://localhost:8787/proxy//",
				fetchHandler: async (url) => {
					if (url.endsWith("/api/bot")) return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
					return { ok: true, status: 200, json: { ok: true, events: [] } };
				},
			});
			await flushAsync();
			assert.equal(env.app.api.API_BASE, "http://localhost:8787/proxy");
			assert.ok(env.fetchCalls.some((c) => c.url === "http://localhost:8787/proxy/api/events"));
		});

		await t.test(`${label}: non-http(s) apiBase falls back to ""`, async (st) => {
			const env = await mountFrontend(st, {
				modulePath,
				url: "https://ifshk-checkin-helper.pages.dev/?apiBase=javascript:alert(1)",
				fetchHandler: async (url) => {
					if (url.endsWith("/api/bot")) return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
					return { ok: true, status: 200, json: { ok: true, events: [] } };
				},
			});
			await flushAsync();
			assert.equal(env.app.api.API_BASE, "");
		});
	}
});

test("9. F-012 regression: ?apiBase= is ignored and untrusted HTML renders as literal text with zero injected elements", async (t) => {
	const xssPayload = "<img src=x onerror=alert(1)><script>evil()</script>";
	const env = await mountFrontend(t, {
		url: "https://ifshk-checkin-helper.pages.dev/?apiBase=https://evil.example",
		clipboardReadText: async () => VALID_STAT_FIRST,
		fetchHandler: async (url) => {
			if (url.endsWith("/api/bot")) return { ok: true, status: 200, json: { ok: true, username: "HKFirstSaturdayBot" } };
			if (url.endsWith("/api/events")) {
				return {
					ok: true,
					status: 200,
					json: {
						ok: true,
						events: [
							{ id: xssPayload, title: xssPayload },
							{ id: 2, title: "Safe Event" },
						],
					},
				};
			}
			if (url.includes("/status")) {
				return {
					ok: true,
					status: 200,
					json: {
						ok: true,
						agentName: "TestAgent",
						agentFaction: "Enlightened",
						checkedIn: true,
						qualifies: false,
						apGained: xssPayload,
					},
				};
			}
			if (url.includes("/submit")) {
				return { ok: false, status: 400, json: { ok: false, error: xssPayload } };
			}
			return { ok: false, status: 404, json: { ok: false, error: "not_found" } };
		},
	});

	await flushAsync();
	// (i) ?apiBase=https://evil.example must be ignored -> API_BASE === ""
	assert.equal(env.app.api.API_BASE, "", "Untrusted ?apiBase= query parameter must not override API_BASE");
	assert.ok(env.fetchCalls.every((c) => c.url.startsWith("/")), "All API requests must stay same-origin");

	// (ii) Multi-event list renders malicious event.id / event.title as literal text
	assert.equal(env.document.body.querySelectorAll("img, script").length, 0, "Event list must not inject <img> or <script>");
	const xssChoice = env.document.querySelectorAll<HTMLButtonElement>(".event-choice")[0];
	assert.equal(xssChoice?.dataset.eventId, xssPayload);
	assert.equal(xssChoice?.textContent, xssPayload);

	// Select malicious event -> submit screen title, submit error, and apGained render as literal text
	xssChoice?.click();
	await flushAsync();
	assert.equal(env.document.querySelector(".screen-title")?.textContent, xssPayload);
	assert.equal(env.document.querySelector(".qualification span")?.textContent, `AP 增加：${xssPayload}`);
	assert.equal(env.document.body.querySelectorAll("img, script").length, 0, "Submit/status screen must not inject <img> or <script>");

	// Trigger submit error containing HTML/script payload
	env.document.querySelector<HTMLButtonElement>("#submitBtn")?.click();
	await flushAsync();
	assert.equal(env.document.querySelector("#error")?.textContent, xssPayload);
	assert.equal(env.document.body.querySelectorAll("img, script").length, 0, "Submit error must not inject <img> or <script>");
});

