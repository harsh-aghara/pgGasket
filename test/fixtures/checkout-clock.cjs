'use strict';

const { performance: clock } = require('node:perf_hooks');

// For tests that manually fire a checkout timer, advance its monotonic clock too.
module.exports = function checkoutClock(t) {
	let now = 0;
	t.mock.method(clock, 'now', () => now);
	const timers = t.mock.method(globalThis, 'setTimeout', () => ({
		unref() {}
	}));
	return () => {
		const [callback, delay] = timers.mock.calls.at(-1).arguments;
		now += delay;
		callback();
	};
};
