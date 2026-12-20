'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool } = require('pg-gasket');

const connectionString = process.env.DATABASE_URL;
const live = { skip: !connectionString && 'set DATABASE_URL' };

test(
	'queued callback gets the same client and a stale release cannot cancel its warning',
	live,
	async () => {
		const raw = new Pool({ connectionString, max: 1 });
		const leaks = [];
		const pool = wrapPool(raw, {
			threshold: 10,
			logger: false,
			onLeak: (info) => leaks.push(info)
		});
		const first = await pool.connect();
		const oldRelease = first.release;
		const next = new Promise((resolve, reject) => {
			pool.connect((error, client, done) => {
				if (error) reject(error);
				else resolve({ client, done });
			});
		});
		await delay(30);
		const beforeHandoff = leaks.length;
		first.release();
		const { client, done } = await next;
		try {
			assert.equal(beforeHandoff, 1);
			assert.deepEqual(leaks[0].pool, { total: 1, idle: 0, waiting: 1 });
			assert.equal(client, first);
			assert.equal(done, client.release);
			assert.notEqual(done, oldRelease);
			assert.throws(oldRelease, /already been released/);
			assert.equal((await client.query('select 1 as n')).rows[0].n, 1);
			await delay(30);
			assert.deepEqual(
				leaks.map((info) => info.id),
				[1, 2]
			);
			assert.equal(leaks[1].pool.waiting, 0);
		} finally {
			done(true);
			await pool.end();
		}
		assert.equal(raw.totalCount, 0);
	}
);

test(
	'connect callback keeps the upstream receiver and success arguments',
	live,
	async () => {
		async function observe(wrap) {
			const pool = wrap(new Pool({ connectionString }));
			try {
				return await new Promise((resolve, reject) => {
					pool.connect(function (error, client, done) {
						if (error) return reject(error);
						const result = {
							receiver: this?.constructor.name,
							argc: arguments.length,
							same: done === client.release
						};
						done();
						resolve(result);
					});
				});
			} finally {
				await pool.end();
			}
		}
		const raw = await observe((pool) => pool);
		assert.deepEqual(await observe(wrapPool), raw);
	}
);

for (const mode of ['promise', 'callback']) {
	test(
		'end suppresses a still-connecting ' + mode + ' checkout',
		live,
		async () => {
			const leaks = [];
			const pool = wrapPool(new Pool({ connectionString }), {
				threshold: 10,
				logger: false,
				onLeak: (info) => leaks.push(info)
			});
			const pending =
				mode === 'promise'
					? pool.connect()
					: new Promise((resolve, reject) => {
							pool.connect((error, client) =>
								error ? reject(error) : resolve(client)
							);
						});
			const ending = pool.end();
			const client = await pending;
			try {
				assert.equal(pool.ending, true);
				assert.equal(pool.ended, false);
				await delay(30);
			} finally {
				client.release();
				await ending;
			}
			assert.equal(pool.ended, true);
			assert.deepEqual(
				leaks.map((info) => info.id),
				[]
			);
		}
	);
}

test(
	'rejected setup reaches both consumers by identity without instrumenting a checkout',
	live,
	async () => {
		const failure = new Error('setup failed');
		const leaks = [];
		const pool = wrapPool(
			new Pool({
				connectionString,
				onConnect: async () => {
					throw failure;
				}
			}),
			{ threshold: 1, logger: false, onLeak: (info) => leaks.push(info) }
		);
		try {
			await assert.rejects(pool.connect(), (err) => err === failure);
			const result = await new Promise((resolve) => {
				pool.connect((...args) => resolve(args));
			});
			assert.equal(result[0], failure);
			assert.equal(result[1], undefined);
			assert.equal(typeof result[2], 'function');
			await delay(15);
			assert.deepEqual(leaks, []);
			assert.equal(pool.totalCount, 0);
		} finally {
			await pool.end();
		}
	}
);

test(
	'decorating a live pool tracks a checkout once and still excludes pool.query',
	live,
	async () => {
		const leaks = [];
		const pool = wrapPool(new Pool({ connectionString, max: 1 }), {
			threshold: 5,
			logger: false,
			onLeak: (info) => leaks.push(info)
		});
		const calls = [];
		for (const key of ['connect', 'query', 'end']) {
			const saved = pool[key];
			pool[key] = function (...args) {
				calls.push(key);
				return Reflect.apply(saved, this, args);
			};
		}
		try {
			await pool.query('select pg_sleep(0.03)');
			assert.deepEqual(leaks, []);
			const client = await pool.connect();
			try {
				assert.equal((await client.query('select 1 as n')).rows[0].n, 1);
				await delay(30);
				assert.deepEqual(
					leaks.map(({ id }) => id),
					[1]
				);
				assert.match(leaks[0].stack, /postgres\.test\.cjs/);
			} finally {
				client.release();
			}
		} finally {
			await pool.end();
		}
		assert.deepEqual(calls, ['query', 'connect', 'connect', 'end']);
	}
);
