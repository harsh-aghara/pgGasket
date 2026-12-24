'use strict';

const assert = require('node:assert/strict');
const { afterEach, test } = require('node:test');
const { wrapPool } = require('../../dist/cjs/index.js');
const { MockPool } = require('../fixtures/mock-pool.cjs');

const originalWarn = console.warn;
afterEach(() => {
	console.warn = originalWarn;
});

test('normalizes invalid options without refusing to wrap the pool', () => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const raw = new MockPool();
	const wrapped = wrapPool(raw, {
		threshold: Infinity,
		sampleRate: NaN,
		unknown: 'x'
	});
	assert.notEqual(wrapped, raw);
	assert.equal(messages.length, 3);
	assert.ok(messages.every((message) => /configuration/.test(message)));
});

test('clamps timer overflow and sampling bounds', async () => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const pool = wrapPool(new MockPool(), { threshold: 9e12, sampleRate: -1 });
	const client = await pool.connect();
	client.release();
	assert.ok(messages.some((message) => /2147483647/.test(message)));
	assert.ok(
		messages.some((message) => /sampleRate was clamped to 0/.test(message))
	);
});

test('normalizes invalid logger and onLeak options with diagnostics', () => {
	const messages = [];
	console.warn = (message) => messages.push(message);
	const raw = new MockPool();
	wrapPool(raw, {
		logger: 123,
		onLeak: 'not-a-func'
	});
	assert.ok(
		messages.some((message) => /logger must be a function/.test(message))
	);
	assert.ok(
		messages.some((message) => /onLeak must be a function/.test(message))
	);
});

test('throwing option getters fall back without suppressing structured warnings', async (t) => {
	const fire = require('../fixtures/checkout-clock.cjs')(t);
	const diagnostics = [];
	console.warn = (message) => diagnostics.push(message);
	const leaks = [];
	const pool = wrapPool(new MockPool(), {
		get threshold() {
			throw new Error('unavailable');
		},
		get sampleRate() {
			throw new Error('unavailable');
		},
		logger: false,
		onLeak(info) {
			leaks.push(info);
		}
	});
	const client = await pool.connect();
	fire();
	client.release();
	assert.equal(leaks.length, 1);
	assert.equal(leaks[0].threshold, 5000);
	assert.match(leaks[0].stack, /options\.test\.cjs/);
	assert.deepEqual(diagnostics, [
		'pg-gasket: internal configuration failure (Error)'
	]);
});
