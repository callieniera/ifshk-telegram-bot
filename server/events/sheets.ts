/**
 * Thin Google Sheets API v4 helper layer.
 * All functions accept a bearer token obtained from GoogleServiceAccountAuth.
 */

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

export type SheetCellValue = string | number | boolean | null | undefined;

export interface ResolvedTab {
	title: string;
	index: number;
	spreadsheetName: string;
}

export class SheetsApiError extends Error {
	readonly status: number;
	readonly sheetsError: unknown;

	constructor(message: string, status: number, sheetsError?: unknown) {
		super(message);
		this.name = "SheetsApiError";
		this.status = status;
		this.sheetsError = sheetsError;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Make a Sheets API request, retrying on 429 and 5xx with bounded exponential backoff.
 */
async function sheetsRequest(
	method: string,
	url: string,
	token: string,
	body?: unknown,
	attempt = 0
): Promise<unknown> {
	const opts: RequestInit = {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		signal: AbortSignal.timeout(15_000),
	};
	if (body !== undefined) opts.body = JSON.stringify(body);

	const res = await fetch(url, opts);
	const rawText = await res.text();
	let data: unknown;
	let jsonParseFailed = false;
	try {
		data = rawText.length ? JSON.parse(rawText) : undefined;
	} catch {
		jsonParseFailed = true;
	}

	if (!res.ok) {
		const status = res.status;
		// Retry transient failures (rate-limit / server errors)
		if ((status === 429 || status >= 500) && attempt < 3) {
			const delay = Math.min(500 * 2 ** attempt, 8000);
			await new Promise((r) => setTimeout(r, delay));
			return sheetsRequest(method, url, token, body, attempt + 1);
		}
		const errorObj = isRecord(data) && isRecord(data.error) ? data.error : undefined;
		const msg = typeof errorObj?.message === "string" ? errorObj.message : `HTTP ${status}`;
		throw new SheetsApiError(`Sheets API: ${msg}`, status, errorObj);
	}

	if (jsonParseFailed) {
		throw new SheetsApiError(`Sheets API: invalid JSON response (HTTP ${res.status})`, res.status);
	}

	return data;
}

/**
 * Verify access and resolve a numeric sheetId (gid) to its tab title.
 * Returns null when the gid is not found in the spreadsheet.
 */
async function resolveTab(token: string, sid: string, gid: string | number): Promise<ResolvedTab | null> {
	const url = `${SHEETS_BASE}/${encodeURIComponent(sid)}?fields=properties.title,sheets.properties`;
	const data = await sheetsRequest("GET", url, token);
	if (!isRecord(data)) return null;
	const sheets = Array.isArray(data.sheets) ? data.sheets : [];
	const numericGid = Number(gid);
	const found = sheets.find(
		(s): s is { properties: { sheetId: number; title: string; index: number } } =>
			isRecord(s) &&
			isRecord(s.properties) &&
			s.properties.sheetId === numericGid &&
			typeof s.properties.title === "string" &&
			typeof s.properties.index === "number"
	);
	if (!found) return null;
	const spreadsheetName = isRecord(data.properties) && typeof data.properties.title === "string" ? data.properties.title : "";
	return { title: found.properties.title, index: found.properties.index, spreadsheetName };
}

/**
 * Read values from a sheet range.
 * Returns a 2-D array; empty array if the range has no data.
 */
async function getRange(token: string, sid: string, range: string): Promise<string[][]> {
	const url = `${SHEETS_BASE}/${encodeURIComponent(sid)}/values/${encodeURIComponent(range)}`;
	const data = await sheetsRequest("GET", url, token);
	if (!isRecord(data) || !Array.isArray(data.values)) return [];
	return data.values.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell)) : []));
}

/**
 * Overwrite a range with new values (RAW input).
 */
async function updateRange(
	token: string,
	sid: string,
	range: string,
	values: SheetCellValue[][]
): Promise<unknown> {
	const url = `${SHEETS_BASE}/${encodeURIComponent(sid)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;
	return sheetsRequest("PUT", url, token, { range, values });
}

/**
 * Append rows after the last row with data in the table (RAW input).
 */
async function appendRows(
	token: string,
	sid: string,
	sheetTitle: string,
	values: SheetCellValue[][]
): Promise<unknown> {
	// Single-quote the sheet title to handle spaces/special chars
	const safeTitle = sheetTitle.replace(/'/g, "\\'");
	const range = `'${safeTitle}'!A1`;
	const url = `${SHEETS_BASE}/${encodeURIComponent(sid)}/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
	return sheetsRequest("POST", url, token, { range, values });
}

function indexToA1(col: number): string {
	let colStr = "";
	let n = col + 1; // Convert 0-indexed to 1-indexed for the algorithm
	while (n > 0) {
		const remainder = (n - 1) % 26;
		colStr = String.fromCharCode(65 + remainder) + colStr;
		n = Math.floor((n - remainder) / 26);
	}
	return colStr;
}

export { resolveTab, getRange, updateRange, appendRows, indexToA1 };
