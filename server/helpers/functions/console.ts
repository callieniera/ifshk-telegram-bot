const colours = {
	reset: "\x1b[0m",
	bright: "\x1b[1m",
	dim: "\x1b[2m",
	underscore: "\x1b[4m",
	blink: "\x1b[5m",
	reverse: "\x1b[7m",
	hidden: "\x1b[8m",

	fg: {
		black: "\x1b[30m",
		red: "\x1b[31m",
		green: "\x1b[32m",
		yellow: "\x1b[33m",
		blue: "\x1b[34m",
		magenta: "\x1b[35m",
		cyan: "\x1b[36m",
		white: "\x1b[37m",
		gray: "\x1b[90m",
	},
	app: {
		appstart: "\x1b[31m",
		telegram: "\x1b[34m",
	} as Record<string, string>,
};

export default (app: string, val1: unknown, val2?: unknown, displaytime?: string | number | Date): void => {
	const timefn = displaytime ? new Date(displaytime) : new Date();
	const timetext = new Date(timefn.setHours(timefn.getHours() + Number(process.env.timezone || 8))).toJSON();
	const appColour = colours.app[app];
	const returnValue = [
		`${colours.fg.gray}${timetext}${colours.reset} `,
		`${appColour ?? colours.fg.yellow}${app}${colours.reset}: `,
		`${String(val1)} `,
	];
	if (val2) returnValue.push(`${appColour ?? ""}${String(val2)}${colours.reset}`);
	console.log(returnValue.join(""));
};
