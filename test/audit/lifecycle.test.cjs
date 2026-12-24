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

test('out-of-order release and stale timers across the active list boundary', async (t) => {
	let now = 0;
	t.mock.method(clock, 'now', () => now);
	const timers = [];
	t.mock.method(globalThis, 'setTimeout', (fire) => {
		const timer = { fire, unref() {} };
		timers.push(timer);
		return timer;
	});
	t.mock.method(globalThis, 'clearTimeout', (timer) => {
		timer.canceled = true;
	});
	const warnings = [];
	const messages = [];
	const clients = Array.from({ length: 24 }, () => ({ release() {} }));
	const pool = wrapPool(
		{
			connect(i) {
				const client = clients[i];
				client.release = () => {};
				return Promise.resolve(client);
			},
			end() {}
		},
		{
			threshold: 1.5,
			onLeak: (info) => warnings.push(info.id),
			logger: (m) => messages.push(m)
		}
	);
	const live = new Map();
	async function take(i) {
		const client = await pool.connect(i);
		live.set(i, { id: timers.length, release: client.release });
	}
	for (let i = 0; i < 16; i++) await take(i);
	const stale = live.get(3).release;
	stale();
	await take(3);
	await take(17);
	stale();
	// Replacing a release while still tracked invalidates the old ID too.
	const superseded = live.get(15).release;
	await take(15);
	superseded();
	let seed = 174;
	for (let i = 0; i < 300; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const k = seed % clients.length;
		if (live.has(k) && seed % 3) {
			live.get(k).release();
			live.delete(k);
		} else await take(k);
	}
	const expected = Array.from(live.values(), (v) => v.id).sort((a, b) => a - b);
	now = 2;
	for (const [i, timer] of timers.entries()) {
		assert.equal(!timer.canceled, expected.includes(i + 1));
		timer.fire();
		timer.fire();
	}
	assert.deepEqual(warnings, expected);
	for (const { release } of live.values()) release();
	assert.equal(messages.length, 2 * expected.length);
	await take(0);
	pool.end();
	assert.equal(timers.at(-1).canceled, true);
	now = 5;
	timers.at(-1).fire();
	assert.deepEqual(warnings, expected);
});

test('simultaneous timers keep each borrower context across promotion', async () => {
	const { AsyncLocalStorage } = require('node:async_hooks');
	const storage = new AsyncLocalStorage();
	const seen = [];
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }), end() {} },
		{
			threshold: 2.5,
			logger: false,
			onLeak({ id, held, stack }) {
				seen.push({ id, held, stack, context: storage.getStore() });
			}
		}
	);
	const clients = await Promise.all(
		Array.from({ length: 32 }, (_, i) =>
			storage.run(i + 1, () => pool.connect())
		)
	);
	await delay(40);
	for (const client of clients) client.release();
	pool.end();
	assert.equal(seen.length, 32);
	assert.equal(new Set(seen.map((e) => e.id)).size, 32);
	for (const event of seen) {
		assert.equal(event.id, event.context);
		assert.ok(event.held >= 2);
		assert.match(event.stack, /lifecycle\.test\.cjs/);
	}
	storage.disable();
});

test('a warning can promote the registry, release and shut down reentrantly', (t) => {
	const fire = require('../fixtures/checkout-clock.cjs')(t);
	const messages = [];
	const pool = wrapPool(
		{
			connect(cb) {
				const client = { release() {} };
				return cb(null, client, client.release, 123);
			},
			end() {}
		},
		{
			logger: (m) => messages.push(m),
			onLeak() {
				for (let i = 0; i < 16; i++) borrow();
				first();
				pool.end();
			}
		}
	);
	function borrow() {
		return pool.connect(function (error, client, done, extra) {
			assert.ifError(error);
			assert.equal(done, client.release);
			assert.equal(arguments.length, 4);
			assert.equal(extra, 123);
			return done;
		});
	}
	const first = borrow();
	fire();
	fire();
	assert.equal(messages.length, 2);
	assert.match(messages[0], /checkout: 1/);
	assert.match(messages[1], /checkout 1 released/);
});
