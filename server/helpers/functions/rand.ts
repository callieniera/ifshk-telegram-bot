import crypto from "node:crypto";

type RandKind = "str" | "int" | "token";

const CHARSETS: Record<RandKind, string> = {
	str: "0123456789abcdef",
	int: "0123456789",
	token: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_",
};

function random(m = 9, func: RandKind = "str"): string {
	let s = "";
	const r = CHARSETS[func];
	for (let i = 0; i < m; i++) {
		s += r.charAt(crypto.randomInt(0, r.length));
	}
	return s;
}

const rand = {
	token(): string {
		return random(32, "token");
	},
	str(m?: number): string {
		return random(m, "str");
	},
	int(m?: number): number {
		return Number(random(m, "int"));
	},
};

export default rand;
