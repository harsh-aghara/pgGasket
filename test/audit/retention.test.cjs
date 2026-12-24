'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { test } = require('node:test');
const {
	setImmediate: turn,
	setTimeout: delay
} = require('node:timers/promises');
const { wrapPool } = require('pg-gasket');

const gc = { skip: !global.gc && 'run with --expose-gc' };

async function survivors(refs) {
	// A WeakRef keeps its target alive through the current job.
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return refs.filter((ref) => ref.deref() !== undefined).length;
}

async function checkOutBatch(pool, storage, refs) {
	const clients = [];
	for (let i = 0; i < 20; i++) {
		clients.push(
			await storage.run({ id: refs.length }, () => {
				refs.push(new WeakRef(storage.getStore()));
				return pool.connect();
			})
		);
	}
	await delay(15);
	return clients;
}

test(
	'released clients become collectible while the pool remains usable',
	gc,
	async () => {
		const refs = [];
		const pool = wrapPool({
			async connect() {
				const client = { release() {} };
				refs.push(new WeakRef(client));
				return client;
			}
		});
		for (let i = 0; i < 1000; i++) (await pool.connect()).release();
		assert.equal(await survivors(refs), 0);
		(await pool.connect()).release();
	}
);

test(
	'a fired timer should not retain the request store until release',
	gc,
	async () => {
		const storage = new AsyncLocalStorage();
		const refs = [];
		let leaks = 0;
		const pool = wrapPool(
			{ connect: async () => ({ release() {} }) },
			{ threshold: 1, sampleRate: 0, logger: false, onLeak: () => leaks++ }
		);
		const clients = await checkOutBatch(pool, storage, refs);
		assert.equal(leaks, clients.length);
		const held = await survivors(refs);
		for (const client of clients) client.release();
		assert.equal(await survivors(refs), 0);
		assert.equal(held, 0);
	}
);

test(
	'a shared pending hook promise should not retain one request store per warning',
	gc,
	async () => {
		const storage = new AsyncLocalStorage();
		let resolve;
		const pending = new Promise((finish) => {
			resolve = finish;
		});
		let warnings = 0;
		const pool = wrapPool(
			{ connect: async () => ({ release() {} }) },
			{
				threshold: 1,
				sampleRate: 0,
				logger: false,
				onLeak() {
					warnings++;
					return pending;
				}
			}
		);
		const refs = [];
		const counts = [];
		for (let batch = 0; batch < 3; batch++) {
			const clients = await checkOutBatch(pool, storage, refs);
			for (const client of clients) client.release();
			counts.push(await survivors(refs));
		}
		assert.equal(warnings, 60);
		resolve();
		assert.equal(await survivors(refs), 0);
		assert.deepEqual(counts, [0, 0, 0]);
	}
);

test('deleted method keys do not keep their wrappers alive', gc, async () => {
	async function exercise(pool) {
		const refs = [];
		for (let i = 0; i < 500; i++) {
			const key = Symbol();
			pool[key] = () => i;
			refs.push(new WeakRef(pool[key]));
			delete pool[key];
		}
		const count = await survivors(refs);
		await pool.end();
		return count;
	}
	const { Pool } = require('pg');
	assert.equal(await exercise(new Pool()), 0);
	assert.equal(await exercise(wrapPool(new Pool())), 0);
});

test(
	'request stores after sequential releases on one live pg connection',
	{
		skip: gc.skip || (!process.env.DATABASE_URL && 'set DATABASE_URL')
	},
	async () => {
		const { Pool } = require('pg');
		const storage = new AsyncLocalStorage();
		let finish;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const raw = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			idleTimeoutMillis: 0
		});
		try {
			// Establish the socket outside any request context.
			await raw.query('select 1');
			let warnings = 0;
			let shared = false;
			const wrapped = wrapPool(raw, {
				threshold: 1,
				sampleRate: 0,
				logger: false,
				onLeak() {
					warnings++;
					if (shared) return pending;
				}
			});
			async function exercise(pool) {
				const refs = [];
				const counts = [];
				for (let i = 1; i <= 20; i++) {
					const client = await storage.run({ i }, () => {
						refs.push(new WeakRef(storage.getStore()));
						return pool.connect();
					});
					await delay(10);
					client.release();
					if (i % 5 === 0) counts.push(await survivors(refs));
				}
				return { refs, counts };
			}
			const baseline = await exercise(raw);
			const normal = await exercise(wrapped);
			shared = true;
			const blocked = await exercise(wrapped);
			finish();
			assert.equal(warnings, 40);
			assert.equal(await survivors(blocked.refs), 0);
			assert.deepEqual(baseline.counts, [0, 0, 0, 0]);
			assert.deepEqual(normal.counts, baseline.counts);
			assert.deepEqual(blocked.counts, baseline.counts);
		} finally {
			await raw.end();
		}
	}
);

test('a shared pending promise has one observer per category and hooks keep their context', async (t) => {
	const storage = new AsyncLocalStorage();
	const fireTimer = require('../fixtures/checkout-clock.cjs')(t);
	const warnings = t.mock.method(console, 'warn', () => {});
	let reject;
	const pending = new Promise((resolve, fail) => {
		reject = fail;
	});
	const then = t.mock.method(pending, 'then');
	const contexts = [];
	function hook() {
		contexts.push(storage.getStore());
		return pending;
	}
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }) },
		{ logger: hook, onLeak: hook }
	);
	for (const name of ['first', 'second']) {
		await storage.run(name, async () => {
			const client = await pool.connect();
			fireTimer();
			client.release();
		});
	}
	assert.deepEqual(contexts, [
		'first',
		'first',
		'first',
		'second',
		'second',
		'second'
	]);
	assert.equal(then.mock.calls.length, 2);
	reject(new Error('offline'));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(
		warnings.mock.calls.map((call) => call.arguments[0]),
		[
			'pg-gasket: internal onLeak callback failure (Error)',
			'pg-gasket: internal warning output failure (Error)'
		]
	);
});

test(
	'pending fulfillment does not pin an unused object argument',
	gc,
	async () => {
		let complete;
		const pending = new Promise((resolve) => {
			complete = resolve;
		});
		const pool = wrapPool({
			connect() {
				return pending;
			}
		});
		function start() {
			const arg = {};
			return { ref: new WeakRef(arg), promise: pool.connect(arg) };
		}
		const { ref, promise } = start();
		assert.equal(await survivors([ref]), 0);
		complete({ release() {} });
		(await promise).release();
	}
);

test(
	'saved releases retain no synthetic clients after shutdown',
	gc,
	async () => {
		for (const count of [4, 32]) {
			const refs = [];
			const saved = [];
			const pool = wrapPool({
				async connect() {
					const client = { release() {} };
					refs.push(new WeakRef(client));
					return client;
				},
				end() {}
			});
			for (let i = 0; i < count; i++)
				saved.push((await pool.connect()).release);
			pool.end();
			assert.equal(await survivors(refs), 0);
			for (const release of saved) release();
		}
	}
);
