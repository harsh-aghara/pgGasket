'use strict';
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const {
	setImmediate: turn,
	setTimeout: delay
} = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool, stateFor } = require('./inspect.cjs');
assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);

async function collect(refs) {
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return refs.filter((r) => r.deref() !== undefined).length;
}

async function storms(sampleRate, asyncHook) {
	let warnings = 0,
		stacks = 0,
		completed = 0,
		late = 0,
		invalid = 0;
	const expected = 4096,
		ids = new Set();
	const onLeak = (info) => {
		warnings++;
		ids.add(info.id);
		if (info.stack) {
			stacks++;
			if (
				!info.stack.includes('diagnostics.cjs') ||
				info.stack.includes('gasketConnect')
			)
				invalid++;
		}
		if (info.held < 2) invalid++;
		late = Math.max(late, info.held - 2);
	};
	const pool = wrapPool(
		{ connect: async () => ({ release() {} }), end() {} },
		{
			threshold: 2,
			sampleRate,
			logger: false,
			onLeak: asyncHook
				? async (info) => {
						onLeak(info);
						await turn();
						completed++;
					}
				: onLeak
		}
	);
	const start = process.cpuUsage();
	const begin = performance.now();
	for (let n = 0; n < expected; n += 512) {
		const clients = await Promise.all(
			Array.from({ length: 512 }, () => pool.connect())
		);
		assert.equal(stateFor(pool).entries.size, 512);
		for (
			let j = 0;
			j < 100 && (asyncHook ? completed : warnings) < n + 512;
			j++
		)
			await delay(2);
		assert.equal(warnings, n + 512);
		for (const c of clients) c.release();
		assert.equal(stateFor(pool).entries.size, 0);
	}
	const cpu = process.cpuUsage(start);
	const wallMs = performance.now() - begin;
	assert.equal(ids.size, expected);
	assert.equal(invalid, 0);
	if (asyncHook) assert.equal(completed, expected);
	assert(
		Math.abs(stacks - expected * sampleRate) <=
			6 * Math.sqrt(expected * sampleRate * (1 - sampleRate))
	);
	pool.end();
	return {
		expected,
		warnings,
		sampleRate,
		stacks,
		asyncHook,
		completed,
		maxLateMs: late,
		wallMs,
		cpuUs: (cpu.user + cpu.system) / expected
	};
}

function callback(pool) {
	return new Promise((resolve, reject) =>
		pool.connect((err, c, done) => {
			if (err) return reject(err);
			assert.equal(c.release, done);
			resolve(c);
		})
	);
}

async function blocked(mode, kind) {
	const failing = kind === 'failure';
	const raw = new Pool({
		max: 1,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: ['shutdown', 'timeout'].includes(kind)
			? 150
			: 5000,
		...(failing ? { database: 'absent_gasket_db' } : {})
	});
	let warnings = 0;
	const pool =
		mode === 'raw'
			? raw
			: wrapPool(raw, {
					sampleRate: mode === 'off' ? 0 : 1,
					logger: false,
					onLeak() {
						warnings++;
					}
				});
	const held = failing ? null : await pool.connect();
	const refs = [],
		callbacks = [];
	const capture = Error.captureStackTrace;
	const connect = raw.connect;
	raw.connect = function (...args) {
		if (typeof args[0] === 'function') callbacks.push(new WeakRef(args[0]));
		return Reflect.apply(connect, this, args);
	};
	let pending;
	const start = performance.now();
	try {
		Error.captureStackTrace = function (h, b) {
			if (b?.name === 'gasketConnect') refs.push(new WeakRef(h));
			return capture(h, b);
		};
		pending = Promise.allSettled(
			Array.from({ length: failing ? 20 : 128 }, (_, i) =>
				(i % 2 ? callback(pool) : pool.connect()).then((c) => c.release())
			)
		);
	} finally {
		Error.captureStackTrace = capture;
	}
	const waiting = pool.waitingCount;
	const atQueue = stateFor(pool)?.entries.size;
	const ending = kind === 'shutdown' ? pool.end() : undefined;
	const aliveAtEnd = ending ? await collect(refs) : undefined;
	if (kind === 'success') held.release();
	const outcomes = await pending;
	const wallMs = performance.now() - start;
	const errors = outcomes.filter((r) => r.status === 'rejected');
	assert.equal(errors.length, kind === 'success' ? 0 : outcomes.length);
	for (const { reason } of errors) {
		if (failing) assert.equal(reason.code, '3D000');
		else assert.match(reason.message, /timeout exceeded/);
	}
	if (held && kind !== 'success') held.release();
	if (!ending && !failing) {
		assert.equal((await raw.query('select 42 n')).rows[0].n, 42);
		assert.equal(pool.idleCount, 1);
	}
	assert.equal(pool.waitingCount, 0);
	await (ending ?? pool.end());
	assert.equal(pool.totalCount, 0);
	assert.equal(warnings, 0);
	const survivors = await collect(refs);
	const retainedCallbacks = await collect(callbacks);
	return {
		mode,
		kind,
		waiting,
		atQueue,
		aliveAtEnd,
		requests: outcomes.length,
		errors: errors.length,
		wallMs,
		captures: refs.length,
		survivors,
		retainedCallbacks,
		warnings,
		ended: pool.ended
	};
}

async function argument() {
	let finish;
	const pending = new Promise((resolve) => {
		finish = resolve;
	});
	const pool = wrapPool({
		connect() {
			return pending;
		}
	});
	function start() {
		const arg = { data: new Uint8Array(1024) };
		return { ref: new WeakRef(arg), promise: pool.connect(arg) };
	}
	const jobs = Array.from({ length: 1024 }, start);
	const refs = jobs.map((j) => j.ref);
	const queued = await collect(refs);
	finish({ release() {} });
	for (const { promise } of jobs) (await promise).release();
	return { queued, afterRelease: await collect(refs) };
}

async function scheduling() {
	const storage = new AsyncLocalStorage();
	const contexts = [];
	const calls = [];
	// Simulate the earliest deadline draining all overdue borrowers.
	await new Promise((resolve) => {
		for (let i = 0; i < 4; i++)
			storage.run(i, () => {
				calls.push(() => contexts.push(storage.getStore()));
				if (!i)
					setTimeout(() => {
						for (const fn of calls) fn();
						resolve();
					}, 3);
			});
	});
	storage.disable();
	return contexts;
}
async function main() {
	const warnings = [],
		acquisitions = [];
	for (const rate of [0, 0.01, 0.05, 0.1, 0.25, 0.5, 1])
		warnings.push(await storms(rate, false));
	for (const rate of [0, 1]) warnings.push(await storms(rate, true));
	for (const mode of ['raw', 'off', 'default'])
		for (const kind of ['success', 'timeout', 'failure', 'shutdown'])
			acquisitions.push(await blocked(mode, kind));
	console.log(
		JSON.stringify({
			warnings,
			acquisitions,
			argument: await argument(),
			sharedTimerContexts: await scheduling()
		})
	);
}
main();
