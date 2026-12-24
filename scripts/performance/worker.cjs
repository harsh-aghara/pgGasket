'use strict';

const assert = require('node:assert/strict');
const {
	performance: clock,
	monitorEventLoopDelay,
	PerformanceObserver: Observer
} = require('node:perf_hooks');
const {
	setImmediate: turn,
	setTimeout: delay
} = require('node:timers/promises');
const { Pool } = require('pg');
const { MockPool } = require('../../test/fixtures/mock-pool.cjs');

assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);
const {
	kind,
	task,
	concurrency,
	count,
	mode,
	max = 4,
	rate
} = JSON.parse(process.argv[2]);
const soak = kind === 'soak';
const gasket = soak ? require('./inspect.cjs') : require(process.env.BUILD);
const raw =
	task === 'mock'
		? new MockPool()
		: new Pool({ max, idleTimeoutMillis: 0, connectionTimeoutMillis: 5000 });
const pool =
	mode === 'raw'
		? raw
		: gasket.wrapPool(
				raw,
				rate !== undefined ? { sampleRate: rate } : undefined
			);
if (mode !== 'raw') assert.notEqual(pool, raw);
const sql = 'select id, label from item where id = $1';
const direct = task === 'poolQuery';
const write = task === 'write';
const tx = task === 'transaction' || write;
const storage =
	task === 'als'
		? new (require('node:async_hooks').AsyncLocalStorage)()
		: undefined;
function deep(n) {
	return n ? deep(n - 1) : pool.connect();
}
function callback(i, start, samples) {
	return new Promise((resolve, reject) => {
		pool.connect((error, client, done) => {
			if (error) return reject(error);
			const acquired = clock.now();
			assert.equal(done, client.release);
			const releasing = clock.now();
			done();
			const end = clock.now();
			samples.acquire[i] = acquired - start;
			samples.release[i] = end - releasing;
			samples.total[i] = end - start;
			resolve();
		});
	});
}

const cycle = ['mock', 'checkout', 'mixed', 'deep', 'als', 'callback'].includes(
	task
);

function checkIdle() {
	assert.equal(raw.waitingCount, 0);
	assert.equal(raw.totalCount, task === 'mock' ? 1 : max);
	assert.equal(raw.idleCount, raw.totalCount);
}

async function work(size, samples) {
	let next = 0;
	async function worker(limit) {
		while (next < limit) {
			const i = next++;
			const id = ((i * 7919) % 10000) + 1;
			const start = clock.now();
			let result;
			if (task === 'callback' || (task === 'mixed' && i % 2)) {
				await callback(i, start, samples);
				continue;
			}
			if (direct) {
				result = await pool.query(sql, [id]);
			} else {
				const client = await (storage
					? storage.run({ i }, () => pool.connect())
					: task === 'deep'
						? deep(20)
						: pool.connect());
				const acquired = clock.now();
				let releasing;
				try {
					if (tx) await client.query(write ? 'begin' : 'begin read only');
					if (task === 'read' || tx || (soak && i % 20 === 0)) {
						result = await client.query(sql, [id]);
					}
					if (write) {
						const r = await client.query(
							'insert into events (id) values ($1) returning id',
							[id]
						);
						assert.equal(r.rows[0].id, id);
					}
					if (tx) await client.query('commit');
				} finally {
					releasing = clock.now();
					client.release();
				}
				const end = clock.now();
				if (samples) {
					samples.acquire[i] = acquired - start;
					samples.release[i] = end - releasing;
					samples.total[i] = end - start;
				}
			}
			if (direct && samples) samples.total[i] = clock.now() - start;
			if (!cycle && (!soak || i % 20 === 0)) {
				assert.equal(result.rows[0].id, id);
				assert.equal(result.rows[0].label, 'item-' + id);
			}
		}
	}
	// Pure promise/nextTick cycles can starve the timer sampling event-loop delay.
	while (next < size) {
		const limit = cycle ? Math.min(next + 256, size) : size;
		await Promise.all(Array.from({ length: concurrency }, () => worker(limit)));
		if (next < size) await turn();
	}
	assert.equal(next, size);
}

function memory() {
	const { rss, heapUsed, heapTotal, external } = process.memoryUsage();
	return { rss, heapUsed, heapTotal, external };
}

function quantiles(times) {
	times.sort();
	const us = (p) => +(1000 * times[Math.ceil(times.length * p) - 1]).toFixed(3);
	return { p50: us(0.5), p95: us(0.95), p99: us(0.99) };
}

async function timing() {
	const samples = { total: new Float64Array(count) };
	if (!direct) {
		samples.acquire = new Float64Array(count);
		samples.release = new Float64Array(count);
	}
	const warmup = Math.ceil(count / (cycle ? 4 : 2));
	await work(warmup, samples);
	checkIdle();
	const loop = monitorEventLoopDelay({ resolution: 1 });
	loop.enable();
	await delay(10);
	const gc = { count: 0, ms: 0 };
	const observer = new Observer((list) => {
		for (const entry of list.getEntries()) {
			if (entry.startTime >= start && entry.startTime < end) {
				gc.count++;
				gc.ms += entry.duration;
			}
		}
	});
	observer.observe({ entryTypes: ['gc'] });
	const before = memory();
	loop.reset();
	const eluStart = clock.eventLoopUtilization();
	const cpuStart = process.cpuUsage();
	const start = clock.now();
	let end = Infinity;
	await work(count, samples);
	end = clock.now();
	const cpuUs = process.cpuUsage(cpuStart);
	const utilization = clock.eventLoopUtilization(eluStart).utilization;
	loop.disable();
	const after = memory();
	const peakKiB = process.resourceUsage().maxRSS;
	checkIdle();
	await turn();
	await turn();
	observer.disconnect();
	const latencyUs = {};
	for (const [key, times] of Object.entries(samples))
		latencyUs[key] = quantiles(times);
	const wallMs = end - start;
	const delayMs = { samples: loop.count };
	if (loop.count) {
		for (const p of [50, 95, 99]) delayMs['p' + p] = loop.percentile(p) / 1e6;
		delayMs.max = loop.max / 1e6;
	}
	return {
		warmup,
		wallMs,
		utilization,
		opsPerSec: (count * 1000) / wallMs,
		latencyUs,
		cpuUs,
		cpuUsPerOp: (cpuUs.user + cpuUs.system) / count,
		delayMs,
		before,
		after,
		peakKiB,
		gc
	};
}

async function collect() {
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return memory();
}

async function sustained() {
	const warmup = 10000;
	await work(warmup);
	const checkpoints = [];
	const state = gasket.stateFor(pool);
	assert.equal(Boolean(state), mode !== 'raw');
	let done = 0;
	for (const n of [
		0,
		10000,
		50000,
		100000,
		250000,
		500000,
		750000,
		1000000,
		count
	].filter((v, i, a) => i === a.indexOf(v))) {
		if (n > count) break;
		const start = clock.now();
		await work(n - done);
		const wallMs = clock.now() - start;
		checkIdle();
		if (state) {
			assert.equal(state.entries.size, 0);
			assert.equal(state.nextId - 1, warmup + n);
		}
		const before = memory();
		assert(before.rss < 300 * 2 ** 20);
		checkpoints.push({
			n,
			wallMs,
			idle: raw.idleCount,
			waiting: raw.waitingCount,
			entries: state?.entries.size,
			registered: state && state.nextId - 1,
			before,
			collected: await collect()
		});
		done = n;
	}
	assert.equal(done, count);
	await pool.end();
	assert.equal(raw.totalCount, 0);
	return { warmup, checkpoints, ended: await collect() };
}

async function main() {
	if (task !== 'mock') {
		const clients = await Promise.all(
			Array.from({ length: max }, () => raw.connect())
		);
		for (const client of clients) client.release();
	}
	if (write) await raw.query('create table events (id integer not null)');
	const result = soak ? await sustained() : await timing();
	if (write) {
		assert.equal(
			(await raw.query('select count(*)::int as n from events')).rows[0].n,
			count + result.warmup
		);
		await raw.query('drop table events');
	}
	if (!soak) await pool.end();
	console.log(JSON.stringify(result));
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
