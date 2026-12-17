export default {
	set(now: Date, target: number): number {
		let result = (59 - now.getMinutes()) * 60 * 1000 + (59 - now.getSeconds()) * 1000 + (1000 - now.getMilliseconds());
		const hour = now.getHours();
		if (hour > target - 1) {
			result = result + (23 - hour) * 60 * 60 * 1000 + target * 60 * 60 * 1000;
		} else {
			result = result + (target - 1 - hour) * 60 * 60 * 1000;
		}
		return result;
	},
	hour(now: Date, interval: number): number {
		return (
			(interval - (now.getHours() % interval) - 1) * 60 * 60 * 1000 +
			(59 - now.getMinutes()) * 60 * 1000 +
			(59 - now.getSeconds()) * 1000 +
			(1000 - now.getMilliseconds())
		);
	},
	minute(now: Date, interval: number): number {
		return (
			(interval - (now.getMinutes() % interval) - 1) * 60 * 1000 +
			(59 - now.getSeconds()) * 1000 +
			(1000 - now.getMilliseconds())
		);
	},
};
