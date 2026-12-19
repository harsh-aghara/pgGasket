'use strict';

const assert = require('node:assert/strict');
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
