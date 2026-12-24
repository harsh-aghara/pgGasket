'use strict';
// Follow up on callback survivors while allSettled results were still live.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { setImmediate: turn } = require('node:timers/promises');
assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);
async function run(pool, kind, style, errors, refs) {
	const held = kind === 'timeout' ? await pool.connect() : null;
	const capture = Error.captureStackTrace;
	let jobs;
	try {
		Error.captureStackTrace = function (h, b) {
			if (b?.name === 'gasketConnect') refs.push(new WeakRef(h));
			return capture(h, b);
		};
		jobs = Array.from({ length: 20 }, () => {
			if (style === 'promise')
				return pool.connect().catch((e) => {
					errors.push(e);
				});
			return new Promise((resolve) =>
				pool.connect((e) => {
					errors.push(e);
					resolve();
				})
			);
		});
	} finally {
		Error.captureStackTrace = capture;
	}
	await Promise.all(jobs);
	if (held) held.release();
	assert.equal(errors.length, 20);
	for (const err of errors) {
		if (kind === 'failure') assert.equal(err.code, '3D000');
		else assert.match(err.message, /timeout exceeded/);
	}
	assert.equal(pool.waitingCount, 0);
}
async function alive(refs) {
	for (let i = 0; i < 4; i++) {
		await turn();
		global.gc();
	}
	return refs.filter((r) => r.deref()).length;
}
async function main() {
	for (const build of ['old', 'new']) {
		const { wrapPool } = require(process.argv[build === 'old' ? 2 : 3]);
		for (const kind of ['timeout', 'failure']) {
			for (const style of ['promise', 'callback']) {
				const raw = new Pool({
					max: 1,
					connectionTimeoutMillis: kind === 'timeout' ? 150 : 5000,
					idleTimeoutMillis: 0,
					...(kind === 'failure' ? { database: 'absent_gasket_db' } : {})
				});
				const pool = wrapPool(raw);
				const errors = [],
					refs = [];
				await run(pool, kind, style, errors, refs);
				const retained = await alive(refs);
				// Drop the original error objects while leaving the pool referenced.
				errors.length = 0;
				const dropped = await alive(refs);
				await pool.end();
				console.log(
					JSON.stringify({
						build,
						kind,
						style,
						n: refs.length,
						retained,
						dropped,
						ended: await alive(refs)
					})
				);
			}
		}
	}
}
main();
