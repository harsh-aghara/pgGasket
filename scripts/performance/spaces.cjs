'use strict';
// Explain late post-GC heap steps. Only this disposable process permits
// dropping the hook index, after shutdown and after all release calls.
const { readFileSync } = require('node:fs');
const { getHeapSpaceStatistics, getHeapCodeStatistics } = require('node:v8');
const { setImmediate: turn } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);
const source = readFileSync(process.env.BUILD, 'utf8');
assert(source.includes('const originalReleases = new WeakMap()'));
const gasket = {};
new Function(
	'require',
	'exports',
	source.replace('const originalReleases =', 'let originalReleases =') +
		'\nexports.drop = () => {originalReleases = null};'
)(require, gasket);
async function point(n) {
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return {
		n,
		heap: process.memoryUsage().heapUsed,
		spaces: Object.fromEntries(
			getHeapSpaceStatistics().map((s) => [s.space_name, s.space_used_size])
		),
		code: getHeapCodeStatistics()
	};
}
async function main() {
	const pool = gasket.wrapPool(
		new Pool({ max: 4, idleTimeoutMillis: 0, connectionTimeoutMillis: 5000 }),
		{ sampleRate: 0 }
	);
	const checkpoints = [];
	let n = 0;
	async function worker(end) {
		while (n < end) {
			const i = n++;
			const c = await pool.connect();
			try {
				if (i % 20 === 0)
					assert.equal(
						(
							await c.query('select id from item where id=$1', [
								(i % 10000) + 1
							])
						).rows[0].id,
						(i % 10000) + 1
					);
			} finally {
				c.release();
			}
		}
	}
	for (const end of [10000, 100000, 250000, 500000, 750000, 1000000]) {
		await Promise.all(Array.from({ length: 16 }, () => worker(end)));
		assert.equal(pool.idleCount, 4);
		checkpoints.push(await point(n));
	}
	await pool.end();
	checkpoints.push(await point('end'));
	gasket.drop();
	checkpoints.push(await point('drop'));
	console.log(JSON.stringify({ build: process.argv[2], checkpoints }));
}
main();
