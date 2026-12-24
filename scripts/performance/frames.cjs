'use strict';
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
function checkout(pool) {
	return pool.connect();
}
function middle(pool) {
	return checkout(pool);
}
function origin(pool) {
	return middle(pool);
}
async function run() {
	await Promise.resolve();
	const observations = [];
	for (const file of process.argv.slice(2)) {
		const events = [];
		const pool = require(file).wrapPool(
			{ connect: async () => ({ release() {} }) },
			{ threshold: 1, logger: false, onLeak: (e) => events.push(e) }
		);
		const client = await origin(pool);
		await delay(30);
		client.release();
		assert.equal(events.length, 1);
		const frames = events[0].stack?.split('\n').slice(1) ?? [];
		if (Error.stackTraceLimit) {
			assert.match(frames[0], /at checkout /);
			assert(!frames.some((line) => line.includes('gasketConnect')));
		} else assert.equal(frames.length, 0);
		observations.push(frames);
	}
	assert.deepEqual(observations[0], observations[1]);
	console.log(
		JSON.stringify({
			node: process.version,
			limit: Error.stackTraceLimit,
			frames: observations[0]
		})
	);
}
run();
