const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool } = require('pg-gasket');

async function run(monitored) {
	const raw = new Pool({ max: 1 });
	const pool = monitored ? wrapPool(raw, { threshold: 100 }) : raw;
	console.log(monitored ? 'With pg-gasket' : 'Raw pg');
	try {
		const client = await pool.connect();
		let waiting;
		try {
			waiting = pool.query('SELECT 1 AS value');
			assert.equal(pool.waitingCount, 1);
			console.log('Second query queued');
			await delay(250);
		} finally {
			client.release();
		}
		assert.equal((await waiting).rows[0].value, 1);
		console.log('Second query completed');
	} finally {
		await pool.end();
	}
}

run(false).then(() => run(true));
