import HTTPGetHandler from "./get.ts";
import HTTPPostHandler from "./post.ts";
import HTTPToken from "./token.ts";
import type { HTTPAppInstances, HTTPAppsLike } from "../types.ts";

class HTTPApps implements HTTPAppsLike {
	readonly get: HTTPGetHandler;
	readonly post: HTTPPostHandler;
	readonly token: HTTPToken;

	headers: Record<string, string> = {
		"Access-Control-Allow-Origin": "https://ifshk-checkin-helper.pages.dev",
		"Access-Control-Allow-Methods": "POST, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Accept, Accept-Language",
		"Access-Control-Allow-Credentials": "true",
		"Access-Control-Max-Age": "300",
	};

	constructor(instances: HTTPAppInstances) {
		this.get = new HTTPGetHandler(instances);
		this.post = new HTTPPostHandler(instances);
		this.token = new HTTPToken();
	}
}

export default HTTPApps;
