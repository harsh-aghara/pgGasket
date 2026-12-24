'use strict';

// Follow up on a single surviving holder in the pilot. Keep weak references
// across batches so a residual reference per batch would accumulate.
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool } = require(process.env.BUILD);

async function alive(refs) {
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return refs.filter((ref) => ref.deref() !== undefined).length;
}

async function queue(pool, refs) {
	const blocker = await pool.connect();
	const capture = Error.captureStackTrace;
	let pending;
	try {
		Error.captureStackTrace = function (holder, boundary) {
			if (boundary?.name === 'gasketConnect') refs.push(new WeakRef(holder));
			capture(holder, boundary);
		};
		pending = Array.from({ length: 1024 }, () =>
			pool.connect().then((client) => client.release())
		);
	} finally {
		Error.captureStackTrace = capture;
	}
	assert.equal(pool.waitingCount, 1024);
	const queued = await alive(refs);
	blocker.release();
	await Promise.all(pending);
	assert.equal(pool.idleCount, 1);
	assert.equal(pool.waitingCount, 0);
	return { queued, drained: await alive(refs) };
}

async function run() {
	const raw = new Pool({
		max: 1,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5000
	});
	const pool = wrapPool(raw);
	const refs = [];
	const batches = [];
	for (let i = 1; i <= 8; i++) {
		const result = await queue(pool, refs);
		assert.equal(refs.length, i * 1024);
		result.later = await alive(refs);
		await raw.query('select 1');
		result.reused = await alive(refs);
		batches.push(result);
	}
	await pool.end();
	return {
		node: process.version,
		captures: refs.length,
		batches,
		ended: await alive(refs)
	};
}
run().then((result) => console.log(JSON.stringify(result)));
