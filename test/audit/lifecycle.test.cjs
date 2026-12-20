'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { performance: clock } = require('node:perf_hooks');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { wrapPool } = require('pg-gasket');

test('an outstanding checkout alone allows natural process exit', () => {
	const output = execFileSync(
		process.execPath,
		[
			'-e',
			`
		const { wrapPool } = require('pg-gasket');
		const pool = wrapPool({ connect: async () => ({ release() {} }) }, { threshold: 60_000 });
		pool.connect().then(() => console.log('acquired'));
	`
		],
		{ encoding: 'utf8', timeout: 5000 }
	);
	assert.equal(output, 'acquired\n');
});

test('the 1001st checkout bypasses tracking and a freed slot is reusable', async (t) => {
	const diagnostics = t.mock.method(console, 'warn', () => {});
	const timers = t.mock.method(globalThis, 'setTimeout');
	const original = () => {};
	const pool = wrapPool(
		{ connect: async () => ({ release: original }) },
		{ threshold: 60_000, sampleRate: 0, logger: false }
	);
	const clients = await Promise.all(
		Array.from({ length: 1002 }, () => pool.connect())
	);
	assert.equal(timers.mock.calls.length, 1000);
	assert.notEqual(clients[999].release, original);
	assert.equal(clients[1000].release, original);
	assert.equal(clients[1001].release, original);
	assert.equal(diagnostics.mock.calls.length, 1);
	assert.match(diagnostics.mock.calls[0].arguments[0], /entry cap/);
	clients.shift().release();
	const replacement = await pool.connect();
	assert.notEqual(replacement.release, original);
	assert.equal(timers.mock.calls.length, 1001);
	for (const client of clients) client.release();
	replacement.release();
});

test('normal checkouts capture but do not format a stack, and do cancel their timer', async (t) => {
	const capture = t.mock.method(Error, 'captureStackTrace');
	// Node 18 leaves the optional V8 formatter undefined by default.
	const previous = Error.prepareStackTrace;
	const format = t.mock.fn(() => 'formatted');
	Error.prepareStackTrace = format;
	t.after(() => {
		if (previous === undefined) delete Error.prepareStackTrace;
		else Error.prepareStackTrace = previous;
	});
	const timers = t.mock.method(globalThis, 'setTimeout');
	const clear = t.mock.method(globalThis, 'clearTimeout');
	const pool = wrapPool({ connect: async () => ({ release() {} }) });
	const client = await pool.connect();
	client.release();
	assert.equal(capture.mock.calls.length, 1);
	assert.equal(format.mock.calls.length, 0);
	assert.equal(timers.mock.calls.length, 1);
	assert.equal(clear.mock.calls[0].arguments[0], timers.mock.calls[0].result);
	void capture.mock.calls[0].arguments[0].stack;
	assert.equal(format.mock.calls.length, 1);
});

test('a failing console is exercised and cannot suppress the real release', async (t) => {
	const output = t.mock.method(console, 'warn', () => {
		throw new Error('offline');
	});
	let released = 0;
	const client = await wrapPool(
		{
			connect: async () => ({
				release() {
					released++;
				}
			})
		},
		{ threshold: 1 }
	).connect();
	await delay(15);
	client.release();
	assert.equal(released, 1);
	const messages = output.mock.calls.map((call) => call.arguments[0]);
	assert.match(messages[0], /possible connection leak/);
	assert.match(messages.at(-1), /released after/);
});

test('an early timer must not turn into a below-threshold leak', async (t) => {
	let now = 0;
	t.mock.method(clock, 'now', () => now);
	const timers = t.mock.method(globalThis, 'setTimeout');
	const leaks = [];
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }) },
		{
			threshold: 10.9,
			logger: false,
			onLeak: (info) => leaks.push(info.held)
		}
	);
	const client = await pool.connect();
	now = 10.2;
	timers.mock.calls[0].arguments[0]();
	const early = leaks.slice();
	now = 11;
	timers.mock.calls.at(-1).arguments[0]();
	client.release();
	assert.deepEqual(early, []);
	assert.deepEqual(leaks, [11]);
});

test('synchronous release from onLeak logs the warning before its follow-up', async () => {
	let client;
	const logs = [];
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }) },
		{
			threshold: 1,
			logger: (message) => logs.push(message.split('\n')[0]),
			onLeak: () => client.release()
		}
	);
	client = await pool.connect();
	await delay(15);
	assert.equal(logs.length, 2);
	assert.match(logs[0], /possible connection leak/);
	assert.match(logs[1], /released after/);
});

test('a reused release method never accumulates nested hooks', async () => {
	let releases = 0;
	const client = {
		release() {
			releases++;
		}
	};
	const pool = wrapPool({ connect: async () => client }, { sampleRate: 0 });
	for (let i = 0; i < 20_000; i++) (await pool.connect()).release();
	assert.equal(releases, 20_000);
});
