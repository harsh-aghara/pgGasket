'use strict';

const assert = require('node:assert/strict');
const { performance: nodePerformance } = require('node:perf_hooks');
const { afterEach, test } = require('node:test');
const { wrapPool } = require('../../dist/cjs/index.js');

const originalWarn = console.warn;
afterEach(() => {
	console.warn = originalWarn;
});

test('passes a synchronous connect error through by identity', () => {
	const expected = new Error('connect failed');
	const pool = {
		connect() {
			throw expected;
		}
	};
	assert.throws(
		() => wrapPool(pool).connect(),
		(actual) => actual === expected
	);
});

test('passes a rejected connect error through by identity', async () => {
	const expected = new Error('connect failed');
	const pool = {
		connect() {
			return Promise.reject(expected);
		}
	};
	await assert.rejects(
		wrapPool(pool).connect(),
		(actual) => actual === expected
	);
});

test('passes non-thenable connect results through unchanged', () => {
	const release = () => {};
	const client = { release };
	for (const expected of [client, { then: true }, null, undefined]) {
		const pool = {
			connect() {
				return expected;
			}
		};
		assert.equal(wrapPool(pool).connect(), expected);
	}
	assert.equal(client.release, release);
});

test('returns the original connect result when reading then throws', () => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const client = {
		get then() {
			throw new TypeError('Cannot access then');
		}
	};
	const proxy = new Proxy(
		{},
		{
			get(target, key) {
				if (key === 'then') throw new Error('Cannot access then');
				return Reflect.get(target, key);
			}
		}
	);
	for (const result of [client, proxy]) {
		const pool = wrapPool({ connect: () => result });
		assert.equal(pool.connect(), result);
	}
	assert.deepEqual(messages, [
		'pg-gasket: internal then inspection failure (TypeError)'
	]);
});

test('returns a frozen client without making a timer when release cannot be hooked', async () => {
	const client = Object.freeze({ release() {} });
	const messages = [];
	console.warn = (message) => messages.push(message);
	const pool = {
		totalCount: 0,
		idleCount: 0,
		waitingCount: 0,
		connect() {
			return Promise.resolve(client);
		}
	};
	assert.equal(await wrapPool(pool, { threshold: 1 }).connect(), client);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(
		messages.filter((message) => /possible connection leak/.test(message))
			.length,
		0
	);
	assert.ok(
		messages.some((message) => /checkout instrumentation/.test(message))
	);
});

test('restores release if registration throws after installing the hook', async (t) => {
	const release = () => 123;
	const client = { release };
	const pool = wrapPool({ connect: () => Promise.resolve(client) });
	t.mock.method(nodePerformance, 'now', () => {
		throw new Error('clock unavailable');
	});
	const checkedOut = await pool.connect();
	assert.equal(checkedOut, client);
	assert.equal(checkedOut.release, release);
	assert.equal(checkedOut.release(), 123);
});

test('cancels a failed timer and restores both release paths', (t) => {
	const release = () => 123;
	const client = { release };
	const timer = {
		unref() {
			throw new Error('unref failed');
		}
	};
	t.mock.method(globalThis, 'setTimeout', () => timer);
	const clear = t.mock.method(globalThis, 'clearTimeout', () => {});
	const pool = wrapPool({
		connect: (callback) => callback(null, client, release)
	});
	pool.connect((error, checkedOut, done) => {
		assert.ifError(error);
		assert.equal(checkedOut.release, release);
		assert.equal(done, release);
		assert.equal(done(), 123);
	});
	assert.equal(clear.mock.calls[0].arguments[0], timer);
});

test('callback done clears tracking even when a third release read would throw', async () => {
	let reads = 0;
	const release = () => 123;
	const client = new Proxy(
		{ release },
		{
			get(target, key) {
				if (key === 'release' && ++reads === 3)
					throw new Error('unexpected release read');
				return Reflect.get(target, key);
			}
		}
	);
	const leaks = [];
	const pool = wrapPool(
		{ connect: (callback) => callback(null, client, release) },
		{ threshold: 1, logger: false, onLeak: (info) => leaks.push(info) }
	);
	pool.connect((error, checkedOut, done) => {
		assert.ifError(error);
		assert.equal(checkedOut, client);
		assert.equal(done(), 123);
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(leaks.length, 0);
});

test('still warns and releases the client when stack capture is unavailable', async (t) => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const timers = t.mock.method(globalThis, 'setTimeout');
	const pool = wrapPool({ connect: async () => ({ release() {} }) });
	const original = Error.captureStackTrace;
	let checkout;
	try {
		Error.captureStackTrace = undefined;
		checkout = pool.connect();
	} finally {
		Error.captureStackTrace = original;
	}
	const client = await checkout;
	const fireTimer = timers.mock.calls[0].arguments[0];
	fireTimer();
	client.release();
	assert.match(messages[0], /internal stack capture failure/);
	assert.match(messages[1], /possible connection leak/);
	assert.match(messages[1], /stack: unavailable/);
	assert.match(messages[2], /released after/);
});

test('a throwing console never changes a client release result', async () => {
	console.warn = () => {
		throw new Error('closed output');
	};
	let released = false;
	const client = {
		release() {
			released = true;
			return 123;
		}
	};
	const pool = {
		connect() {
			return Promise.resolve(client);
		}
	};
	const wrapped = wrapPool(pool, { threshold: 1 });
	const checkedOut = await wrapped.connect();
	assert.equal(checkedOut.release(), 123);
	assert.equal(released, true);
});

test('fulfilled async hooks produce no internal diagnostics', async (t) => {
	const diagnostics = [];
	console.warn = (message) => diagnostics.push(message);
	const timers = t.mock.method(globalThis, 'setTimeout');
	const events = [];
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }) },
		{
			onLeak: async (info) => events.push(info.id),
			logger: async (message) => events.push(message)
		}
	);
	const client = await pool.connect();
	const fireTimer = timers.mock.calls[0].arguments[0];
	fireTimer();
	client.release();
	assert.equal(events[0], 1);
	assert.match(events[1], /possible connection leak/);
	assert.match(events[2], /released after/);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(diagnostics, []);
});

test('a pending onLeak does not delay warnings or release, even if it later rejects', async (t) => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const timers = t.mock.method(globalThis, 'setTimeout');
	let rejectHook;
	const pending = new Promise((resolve, reject) => {
		rejectHook = reject;
	});
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }) },
		{ onLeak: () => pending }
	);
	const client = await pool.connect();
	const fireTimer = timers.mock.calls[0].arguments[0];
	fireTimer();
	assert.match(messages[0], /possible connection leak/);
	client.release();
	assert.match(messages[1], /released after/);
	rejectHook(new Error('monitoring offline'));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(messages.slice(2), [
		'pg-gasket: internal onLeak callback failure (Error)'
	]);
});

test('observes rejected function and object loggers and reports the failure once', async (t) => {
	const diagnostics = [];
	console.warn = (message) => diagnostics.push(message);
	const timers = t.mock.method(globalThis, 'setTimeout');
	const messages = [];
	async function warn(message) {
		messages.push(message);
		throw new Error('logger offline');
	}
	for (const logger of [warn, { warn }]) {
		const pool = wrapPool(
			{ connect: async () => ({ release() {} }) },
			{ logger, onLeak: async () => {} }
		);
		const client = await pool.connect();
		const fireTimer = timers.mock.calls.at(-1).arguments[0];
		fireTimer();
		client.release();
	}
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(messages.length, 4);
	assert.deepEqual(diagnostics, [
		'pg-gasket: internal warning output failure (Error)'
	]);
});
