export interface Env {
	API_BASE?: string;
}

const DEFAULT_API_BASE = "https://api.akimiyabi.com/ifshk";

const STRIPPED_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"transfer-encoding",
	"cf-connecting-ip",
	"cf-ipcountry",
	"cf-ray",
	"cf-visitor",
	"x-forwarded-host",
	"x-forwarded-proto",
]);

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
	const upstreamBase = (context.env?.API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
	const incomingUrl = new URL(context.request.url);
	const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`;

	const forwardHeaders = new Headers();
	for (const [key, value] of context.request.headers.entries()) {
		if (STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
		forwardHeaders.append(key, value);
	}

	const method = context.request.method.toUpperCase();
	const init: RequestInit = {
		method,
		headers: forwardHeaders,
		redirect: "manual",
	};

	if (method !== "GET" && method !== "HEAD" && context.request.body !== null) {
		init.body = await context.request.arrayBuffer();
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
