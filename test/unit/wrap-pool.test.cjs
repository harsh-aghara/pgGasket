'use strict';

const assert = require('node:assert/strict');
const { performance: nodePerformance } = require('node:perf_hooks');
const { afterEach, test } = require('node:test');
const checkoutClock = require('../fixtures/checkout-clock.cjs');
const { wrapPool } = require('../../dist/cjs/index.js');
const { MockPool } = require('../fixtures/mock-pool.cjs');

const originalWarn = console.warn;
let warnings;

afterEach(() => {
	console.warn = originalWarn;
});

function captureWarnings() {
	warnings = [];
	console.warn = (message) => warnings.push(message);
}

test('preserves pool and client behavior while tracking consumer connect', async () => {
	captureWarnings();
	const raw = new MockPool();
	const pool = wrapPool(raw, { threshold: 25 });
	assert.equal(pool instanceof MockPool, true);
	assert.equal(pool.connect, pool.connect);
	assert.equal(
		pool.on('x', () => {}),
		pool
	);
	const client = await pool.connect();
	assert.equal(client, raw.client);
	client.release();
	await new Promise((resolve) => setTimeout(resolve, 35));
	assert.deepEqual(warnings, []);
});

test('warns once with a consumer stack and writes a late-release note', async () => {
	captureWarnings();
	const pool = wrapPool(new MockPool(), { threshold: 5 });
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /^pg-gasket: possible connection leak/m);
	assert.match(warnings[0], /wrap-pool\.test\.cjs/);
	assert.doesNotMatch(warnings[0], /gasketConnect/);
	client.release();
	assert.equal(warnings.length, 2);
	assert.match(warnings[1], /^pg-gasket: checkout 1 released after \d+ms$/);
	assert.throws(() => client.release(), /Release called on client/);
	assert.equal(warnings.length, 2);
});

test('wall clock jumps do not change checkout durations', async (t) => {
	captureWarnings();
	const timers = t.mock.method(globalThis, 'setTimeout');
	let wallTime = 100_000;
	let monotonicTime = 10.75;
	t.mock.method(Date, 'now', () => wallTime);
	t.mock.method(nodePerformance, 'now', () => monotonicTime);
	const leaks = [];
	const pool = wrapPool(new MockPool(), {
		threshold: 50,
		onLeak: (info) => leaks.push(info)
	});
	const client = await pool.connect();
	const fireTimer = timers.mock.calls[0].arguments[0];

	wallTime += 60_000;
	monotonicTime += 50.75;
	fireTimer();
	assert.equal(leaks[0].held, 50);
	assert.match(warnings[0], /^held: 50ms$/m);

	wallTime -= 120_000;
	monotonicTime += 25.5;
	client.release();
	assert.match(warnings[1], /released after 76ms$/);
});

test('does not report a late release when the original release throws', async () => {
	captureWarnings();
	const failure = new Error('release failed');
	const client = {
		release() {
			throw failure;
		}
	};
	const pool = wrapPool({ connect: async () => client }, { threshold: 5 });
	const checkedOut = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.match(warnings[0], /possible connection leak/);
	assert.throws(
		() => checkedOut.release(),
		(error) => error === failure
	);
	assert.equal(warnings.length, 1);
});

test('cancels the checkout timer even if release throws before the threshold', async (t) => {
	captureWarnings();
	const timer = { unref() {} };
	t.mock.method(globalThis, 'setTimeout', () => timer);
	const clear = t.mock.method(globalThis, 'clearTimeout', () => {});
	const client = {
		release() {
			throw new Error('release failed');
		}
	};
	const pool = wrapPool({ connect: async () => client });
	const checkedOut = await pool.connect();
	assert.throws(() => checkedOut.release(), /release failed/);
	assert.equal(clear.mock.calls.length, 1);
	assert.equal(clear.mock.calls[0].arguments[0], timer);
	assert.deepEqual(warnings, []);
});

test('does not report a promise returned by done as a completed release', async () => {
	captureWarnings();
	const failure = new Error('release failed');
	let result;
	const client = {
		release() {
			result = Promise.reject(failure);
			return result;
		}
	};
	const pool = wrapPool(
		{ connect: (callback) => callback(null, client, client.release) },
		{ threshold: 5 }
	);
	const done = pool.connect((error, checkedOut, release) => release);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.match(warnings[0], /possible connection leak/);
	const returned = done();
	await assert.rejects(returned, (error) => error === failure);
	assert.equal(returned, result);
	assert.equal(warnings.length, 1);
});

test('does not track pool.query internal checkouts', async () => {
	captureWarnings();
	const raw = new MockPool();
	const pool = wrapPool(raw, { threshold: 5 });
	await pool.query('select 1');
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(raw.connectCalls, 1);
	assert.deepEqual(warnings, []);
});

test('supports callback connect and replaces done with the hooked release', () => {
	captureWarnings();
	const raw = new MockPool();
	const pool = wrapPool(raw, { threshold: 25 });
	pool.connect((error, client, done) => {
		assert.equal(error, undefined);
		assert.equal(done, client.release);
		done(true);
	});
	assert.equal(raw.removed, 1);
});

test('passes pg-pool double release errors through unchanged', async () => {
	captureWarnings();
	const pool = wrapPool(new MockPool(), { threshold: 25 });
	const client = await pool.connect();
	client.release();
	assert.throws(() => client.release(), /Release called on client/);
	assert.deepEqual(warnings, []);
});

test('fractional sampling only affects the stack attached to a warning', async (t) => {
	const fireTimer = checkoutClock(t);
	const leaks = [];
	const pool = wrapPool(new MockPool(), {
		logger: false,
		sampleRate: 0.1,
		onLeak: (info) => leaks.push(info)
	});
	const random = t.mock.method(Math, 'random', () => 0.1);
	random.mock.mockImplementationOnce(() => 0.09);

	for (let i = 0; i < 2; i++) {
		const client = await pool.connect();
		fireTimer();
		client.release();
	}

	assert.equal(leaks.length, 2);
	assert.match(leaks[0].stack, /wrap-pool\.test\.cjs/);
	assert.doesNotMatch(leaks[0].stack, /gasketConnect/);
	assert.equal(leaks[1].stack, undefined);
});

test('unsampled warnings omit stacks and invalid options fail open', async () => {
	captureWarnings();
	const pool = wrapPool(new MockPool(), {
		threshold: 5,
		sampleRate: 0,
		typo: true
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.match(warnings.at(-1), /stack: unavailable/);
	assert.ok(warnings.some((line) => /unknown option/.test(line)));
	client.release();
});

test('pool.end cancels active checkout timers and suppresses leak warnings', async () => {
	captureWarnings();
	const raw = new MockPool();
	const pool = wrapPool(raw, { threshold: 10 });
	assert.equal(pool.end, pool.end);
	const client = await pool.connect();
	await pool.end();
	assert.equal(raw.ended, true);
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.deepEqual(warnings, []);
	client.release();
	assert.deepEqual(warnings, []);
});

test('warns when re-wrapping an already wrapped pool with new options', () => {
	captureWarnings();
	const raw = new MockPool();
	const wrapped1 = wrapPool(raw, { threshold: 50 });
	assert.deepEqual(warnings, []);

	const wrapped2 = wrapPool(wrapped1, { threshold: 100 });
	assert.equal(wrapped2, wrapped1);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /pool is already wrapped; options were ignored/);

	const wrapped3 = wrapPool(raw, { threshold: 100 });
	assert.equal(wrapped3, wrapped1);
	assert.equal(warnings.length, 2);
	assert.match(warnings[1], /pool is already wrapped; options were ignored/);

	const wrapped4 = wrapPool(wrapped1);
	const wrapped5 = wrapPool(raw);
	assert.equal(wrapped4, wrapped1);
	assert.equal(wrapped5, wrapped1);
	assert.equal(warnings.length, 2);
});

test('routes warnings to a custom function logger', async () => {
	captureWarnings();
	const raw = new MockPool();
	const customLogs = [];
	const pool = wrapPool(raw, {
		threshold: 5,
		logger: (msg) => customLogs.push({ msg, released: raw.client.released })
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(warnings.length, 0);
	assert.equal(customLogs.length, 1);
	assert.match(customLogs[0].msg, /possible connection leak/);
	assert.equal(customLogs[0].released, false);
	client.release();
	assert.equal(customLogs.length, 2);
	assert.match(customLogs[1].msg, /released after/);
	assert.equal(customLogs[1].released, true);
});

test('routes warnings to a custom object logger with a warn method', async () => {
	captureWarnings();
	const objectLogs = [];
	const customLogger = {
		warn: (msg) => objectLogs.push(msg)
	};
	const pool = wrapPool(new MockPool(), {
		threshold: 5,
		logger: customLogger
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(warnings.length, 0);
	assert.equal(objectLogs.length, 1);
	assert.match(objectLogs[0], /possible connection leak/);
	client.release();
});

test('skips stack sampling when both warning outputs are disabled', async (t) => {
	const capture = t.mock.method(Error, 'captureStackTrace');
	const random = t.mock.method(Math, 'random', () => 0);

	for (const sampleRate of [1, 0.1]) {
		const pool = wrapPool(new MockPool(), { logger: false, sampleRate });
		const client = await pool.connect();
		client.release();
	}

	assert.equal(capture.mock.calls.length, 0);
	assert.equal(random.mock.calls.length, 0);
});

test('suppresses text warnings when logger is set to false', async () => {
	captureWarnings();
	const pool = wrapPool(new MockPool(), {
		threshold: 5,
		logger: false
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(warnings.length, 0);
	client.release();
	assert.equal(warnings.length, 0);
});

test('invokes onLeak callback with structured leak details', async () => {
	captureWarnings();
	const leaks = [];
	const pool = wrapPool(new MockPool(), {
		threshold: 5,
		logger: false,
		onLeak: (info) => leaks.push(info)
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(warnings.length, 0);
	assert.equal(leaks.length, 1);
	assert.equal(typeof leaks[0].id, 'number');
	assert.ok(leaks[0].held >= 4);
	assert.equal(leaks[0].threshold, 5);
	assert.equal(typeof leaks[0].stack, 'string');
	assert.deepEqual(leaks[0].pool, { total: 1, idle: 0, waiting: 0 });
	client.release();
});

test('reports invalid pool counts as unavailable without coercing values', async (t) => {
	captureWarnings();
	const fireTimer = checkoutClock(t);
	const raw = { connect: async () => ({ release() {} }), idleCount: 0 };
	const counts = [];
	const pool = wrapPool(raw, { onLeak: (info) => counts.push(info.pool) });
	for (const value of [
		-1,
		0.5,
		Infinity,
		-Infinity,
		NaN,
		Number.MAX_SAFE_INTEGER + 1,
		undefined,
		null,
		true,
		'5',
		'',
		Symbol('count')
	]) {
		raw.totalCount = value;
		const client = await pool.connect();
		fireTimer();
		assert.deepEqual(counts.at(-1), { total: null, idle: 0, waiting: null });
		assert.match(
			warnings.at(-1),
			/pool: total=unavailable, idle=0, waiting=unavailable$/
		);
		client.release();
	}
});

test('isolates throwing pool getters and reports their failure only once', async (t) => {
	captureWarnings();
	const fireTimer = checkoutClock(t);
	const raw = {
		connect: async () => ({ release() {} }),
		totalCount: 20,
		waitingCount: 3
	};
	const counts = [];
	const pool = wrapPool(raw, { onLeak: (info) => counts.push(info.pool) });
	const unavailable = {
		get() {
			throw new Error('metric unavailable');
		}
	};
	Object.defineProperty(raw, 'idleCount', unavailable);
	const first = await pool.connect();
	fireTimer();
	assert.deepEqual(counts[0], { total: 20, idle: null, waiting: 3 });
	assert.match(warnings.at(-1), /pool: total=20, idle=unavailable, waiting=3$/);
	first.release();

	Object.defineProperty(raw, 'totalCount', unavailable);
	Object.defineProperty(raw, 'waitingCount', unavailable);
	const second = await pool.connect();
	fireTimer();
	assert.deepEqual(counts[1], { total: null, idle: null, waiting: null });
	assert.match(warnings.at(-1), /possible connection leak/);
	second.release();
	assert.equal(
		warnings.filter((line) => /internal pool counts failure/.test(line)).length,
		1
	);
});

test('catches throwing onLeak and logger without breaking client release', async () => {
	captureWarnings();
	const pool = wrapPool(new MockPool(), {
		threshold: 5,
		logger: {
			warn() {
				throw new Error('logger broke');
			}
		},
		onLeak() {
			throw new Error('onLeak broke');
		}
	});
	const client = await pool.connect();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.doesNotThrow(() => client.release());
});
