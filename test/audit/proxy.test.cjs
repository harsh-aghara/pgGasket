'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool } = require('pg-gasket');

for (const method of ['connect', 'query', 'end']) {
	test('a decorator can delegate to the saved ' + method, async () => {
		async function exercise(pool) {
			// Exercise real pg methods with a deterministic error and no network I/O.
			await pool.end();
			const original = pool[method];
			let calls = 0;
			pool[method] = function (...args) {
				calls++;
				return Reflect.apply(original, this, args);
			};
			const result =
				method === 'query' ? pool.query('select 1') : pool[method]();
			await assert.rejects(result, /end/);
			assert.equal(calls, 1);
		}
		await exercise(new Pool());
		await exercise(wrapPool(new Pool()));
	});
}

test('the pool Client constructor remains constructible', () => {
	const raw = new Pool();
	const pool = wrapPool(raw);
	assert.ok(new raw.Client() instanceof raw.Client);
	assert.ok(new pool.Client() instanceof raw.Client);
});

test('the pool Promise constructor retains its static methods', async () => {
	const raw = new Pool();
	assert.equal(
		await wrapPool(raw).Promise.resolve(1),
		await raw.Promise.resolve(1)
	);
});

test('the connect error callback keeps upstream arity after end', async () => {
	const raw = new Pool();
	const pool = wrapPool(raw);
	await pool.end();
	function observe(error) {
		assert.ok(error instanceof Error);
		return [error.message, arguments.length];
	}
	assert.deepEqual(pool.connect(observe), raw.connect(observe));
});

test('frozen data and setter-only own properties obey Proxy get invariants', () => {
	const raw = new Pool();
	const marker = Symbol.for('pg-gasket.wrapped');
	Object.defineProperty(raw, 'fixed', { value: () => 1 });
	Object.defineProperty(raw, marker, { set() {} });
	const pool = wrapPool(raw);
	assert.equal(pool.fixed, raw.fixed);
	assert.equal(Reflect.get(pool, marker), Reflect.get(raw, marker));
});

test('receiver overrides apply to the actual pool, including end cleanup', async () => {
	const leaks = [];
	const owner = new Pool();
	owner.connect = async () => ({ release() {} });
	const other = new Pool();
	const pool = wrapPool(owner, {
		threshold: 1,
		logger: false,
		onLeak: (info) => leaks.push(info.id)
	});
	const client = await pool.connect();
	await pool.end.call(other);
	assert.equal(other.ended, true);
	assert.equal(owner.ended, false);
	await delay(15);
	client.release();
	await pool.end();
	assert.deepEqual(leaks, [1]);
});

test('done forwards its receiver, arguments and result and clears tracking', async () => {
	const receiver = {};
	const reason = new Error('discard');
	const result = {};
	const client = {
		release(...args) {
			assert.equal(this, receiver);
			assert.deepEqual(args, [reason, true]);
			return result;
		}
	};
	const leaks = [];
	const pool = wrapPool(
		{
			connect: (cb) => cb(undefined, client, client.release)
		},
		{ threshold: 1, logger: false, onLeak: (info) => leaks.push(info) }
	);
	const done = pool.connect((err, checkedOut, release) => {
		assert.ifError(err);
		assert.equal(checkedOut, client);
		return release;
	});
	assert.equal(done.call(receiver, reason, true), result);
	await delay(15);
	assert.deepEqual(leaks, []);
});

test('a frozen connect is passed through with a diagnostic', async () => {
	const messages = [];
	const raw = Object.freeze({ connect: async () => ({ release() {} }) });
	const pool = wrapPool(raw, { logger: (msg) => messages.push(msg) });
	assert.equal(pool.connect, raw.connect);
	assert.equal(messages.length, 1);
	assert.match(messages[0], /connect cannot be instrumented/);
	(await pool.connect()).release();
});
