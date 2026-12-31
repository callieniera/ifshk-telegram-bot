export interface Env {
	API_BASE?: string;
}

const DEFAULT_API_BASE = "https://api.akimiyabi.com/ifshk";

const MAX_BODY_BYTES = 64 * 1024;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;

const ALLOWED_ROUTES: ReadonlyArray<{ pattern: RegExp; methods: ReadonlySet<string> }> = [
	{ pattern: /^\/api\/bot$/, methods: new Set(["GET", "OPTIONS"]) },
	{ pattern: /^\/api\/events$/, methods: new Set(["GET", "OPTIONS"]) },
	{ pattern: /^\/api\/events\/\d+\/status$/, methods: new Set(["GET", "OPTIONS"]) },
	{ pattern: /^\/api\/events\/\d+\/submit$/, methods: new Set(["POST", "OPTIONS"]) },
];

const STRIPPED_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"transfer-encoding",
	"te",
	"upgrade",
	"cf-connecting-ip",
	"cf-ipcountry",
	"cf-ray",
	"cf-visitor",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"forwarded",
	"x-telegram-bot-api-secret-token",
]);

function extractRawPathname(rawUrl: string): string {
	const afterScheme = rawUrl.indexOf("://");
	const pathStart = afterScheme === -1 ? 0 : rawUrl.indexOf("/", afterScheme + 3);
	if (pathStart === -1) return "/";
	const queryStart = rawUrl.indexOf("?", pathStart);
	const hashStart = rawUrl.indexOf("#", pathStart);
	let pathEnd = rawUrl.length;
	if (queryStart !== -1 && queryStart < pathEnd) pathEnd = queryStart;
	if (hashStart !== -1 && hashStart < pathEnd) pathEnd = hashStart;
	return rawUrl.slice(pathStart, pathEnd);
}

async function readBodyWithCap(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined;
}

function rewriteSetCookie(cookie: string): string {
	return String(cookie)
		.replace(/;\s*domain=[^;]*/gi, "")
		.replace(/;\s*samesite\s*=\s*none\b/gi, "; SameSite=Lax");
}

function getUpstreamSetCookies(headers: Headers): string[] {
	if (typeof headers.getSetCookie === "function") {
		return headers.getSetCookie();
	}
	const single = headers.get("set-cookie");
	return single ? [single] : [];
}

export const onRequest: PagesFunction<Env> = async (context) => {
	const rawPathname = extractRawPathname(context.request.url);
	if (ENCODED_TRAVERSAL_RE.test(rawPathname) || rawPathname.includes("..")) {
		return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
	}

	const incomingUrl = new URL(context.request.url);
	const matchedRoute = ALLOWED_ROUTES.find((route) => route.pattern.test(incomingUrl.pathname));
	if (!matchedRoute) {
		return Response.json({ ok: false, error: "not_found" }, { status: 404 });
	}

	const method = context.request.method.toUpperCase();
	if (!matchedRoute.methods.has(method)) {
		return Response.json(
			{ ok: false, error: "method_not_allowed" },
			{ status: 405, headers: { Allow: [...matchedRoute.methods].join(", ") } }
		);
	}

	const upstreamBase = (context.env?.API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
	const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`;

	const forwardHeaders = new Headers();
	for (const [key, value] of context.request.headers.entries()) {
		if (STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
		forwardHeaders.append(key, value);
	}

	const init: RequestInit = {
		method,
		headers: forwardHeaders,
		redirect: "manual",
	};

	if (method !== "GET" && method !== "HEAD" && context.request.body !== null) {
		const contentLengthHeader = context.request.headers.get("content-length");
		if (contentLengthHeader !== null) {
			const contentLength = Number(contentLengthHeader);
			if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
				return Response.json({ ok: false, error: "payload_too_large" }, { status: 413 });
			}
		}
		const buffered = await readBodyWithCap(context.request.body, MAX_BODY_BYTES);
		if (buffered === null) {
			return Response.json({ ok: false, error: "payload_too_large" }, { status: 413 });
		}
		init.body = buffered;
	}

	const upstreamResponse = await fetch(targetUrl, init);

	const responseHeaders = new Headers();
	for (const [key, value] of upstreamResponse.headers.entries()) {
		const lower = key.toLowerCase();
		if (lower === "set-cookie" || lower.startsWith("access-control-")) continue;
		responseHeaders.append(key, value);
	}

	for (const cookie of getUpstreamSetCookies(upstreamResponse.headers)) {
		responseHeaders.append("set-cookie", rewriteSetCookie(cookie));
	}

	return new Response(upstreamResponse.body, {
		status: upstreamResponse.status,
		statusText: upstreamResponse.statusText,
		headers: responseHeaders,
	});
};
