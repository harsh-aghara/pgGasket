'use strict';
const { Session } = require('node:inspector/promises');
const { MockPool } = require('../../test/fixtures/mock-pool.cjs');
const { Pool } = require('pg');
const assert = require('node:assert/strict');
const [build, mode, task, type] = process.argv.slice(2);
const raw =
	task === 'mock'
		? new MockPool()
		: new Pool({ max: 4, idleTimeoutMillis: 0, connectionTimeoutMillis: 5000 });
const pool =
	mode === 'raw'
		? raw
		: require(process.env.BUILD).wrapPool(raw, { sampleRate: Number(mode) });
async function work(n) {
	for (let i = 0; i < n; i++) {
		const c = await pool.connect();
		c.release();
		if ((i & 255) === 255) await new Promise((r) => setImmediate(r));
	}
}
async function main() {
	await work(20000);
	const session = new Session();
	session.connect();
	const cpu = type === 'cpu';
	const n = 150000;
	if (cpu) {
		await session.post('Profiler.enable');
		await session.post('Profiler.setSamplingInterval', { interval: 200 });
		await session.post('Profiler.start');
	} else
		await session.post('HeapProfiler.startSampling', {
			samplingInterval: 8192,
			includeObjectsCollectedByMajorGC: true,
			includeObjectsCollectedByMinorGC: true
		});
	await work(n);
	const { profile } = await session.post(
		cpu ? 'Profiler.stop' : 'HeapProfiler.stopSampling'
	);
	session.disconnect();
	const sum = {};
	function add(node) {
		const { functionName, url, lineNumber } = node.callFrame;
		const key =
			(functionName || '<anonymous>') +
			' ' +
			url.split('/').slice(-2).join('/') +
			':' +
			(lineNumber + 1);
		const val = cpu ? node.hitCount : node.selfSize;
		if (val) sum[key] = (sum[key] || 0) + val;
		if (!cpu) node.children.forEach(add);
	}
	if (cpu) profile.nodes.forEach(add);
	else add(profile.head);
	assert.equal(raw.idleCount, raw.totalCount);
	await pool.end();
	console.log(
		JSON.stringify({
			build,
			mode,
			task,
			type,
			n,
			total: Object.values(sum).reduce((a, b) => a + b, 0),
			self: Object.fromEntries(Object.entries(sum).sort((a, b) => b[1] - a[1]))
		})
	);
}
main();
