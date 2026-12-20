'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { wrapPool } = require('../../dist/cjs/index.js');
const { MockPool } = require('../fixtures/mock-pool.cjs');

test('100,000 checkout/release cycles finish without warnings or cap exhaustion', async (t) => {
	const warnings = t.mock.method(console, 'warn', () => {});
	const pool = wrapPool(new MockPool(), { threshold: 60_000, sampleRate: 0 });
	for (let index = 0; index < 100_000; index += 1) {
		const client = await pool.connect();
		client.release();
	}
	assert.equal(pool.connectCalls, 100_000);
	assert.equal(pool.idleCount, 1);
	assert.equal(warnings.mock.calls.length, 0);
});
