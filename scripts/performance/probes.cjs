'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { execFileSync } = require('node:child_process');
const {
	setImmediate: turn,
	setTimeout: delay
} = require('node:timers/promises');
const { Pool } = require('pg');
const { wrapPool, stateFor } = require('./inspect.cjs');

const release = () => {};
const fixture = () => ({ connect: async () => ({ release }), end() {} });
const many = (count, fn) => Array.from({ length: count }, fn);
async function collectedHeap() {
	for (let i = 0; i < 3; i++) {
		await turn();
		global.gc();
	}
	return process.memoryUsage().heapUsed;
}
async function survivors(refs) {
	await collectedHeap();
	return refs.filter((ref) => ref.deref() !== undefined).length;
}

async function capacity() {
	const diagnostics = [];
	const warn = console.warn;
	console.warn = (msg) => diagnostics.push(msg);
	try {
		const options = { threshold: 60000, logger: false, sampleRate: 0 };
		const a = wrapPool(fixture(), options);
		const b = wrapPool(fixture(), options);
		const clients = await Promise.all(many(1024, () => a.connect()));
		const other = await b.connect();
		const entries = stateFor(a).entries;
		const peak = entries.size;
		const unref = [...entries.values()].filter((e) => !e.timer.hasRef()).length;
		const bypassed = clients.filter((c) => c.release === release).length;
		assert.equal(peak, 1000);
		assert.equal(unref, peak);
		assert.equal(bypassed, 24);
		assert.notEqual(clients[999].release, release);
		assert.equal(clients[1000].release, release);
		assert.equal(stateFor(b).entries.size, 1);
		assert.equal(diagnostics.length, 1);
		assert.match(diagnostics[0], /entry cap/);
		clients.shift().release();
		assert.equal(entries.size, 999);
		const replacement = await a.connect();
		assert.notEqual(replacement.release, release);
		assert.equal(entries.size, 1000);
		replacement.release();
		for (const client of clients) client.release();
		assert.equal(entries.size, 0);
		b.end();
		assert.equal(stateFor(b).entries.size, 0);
		other.release();
		a.end();
		return {
			peak,
			unref,
			bypassed,
			diagnostics,
			recovered: true,
			afterRelease: entries.size,
			otherAfterEnd: stateFor(b).entries.size
		};
	} finally {
		console.warn = warn;
	}
}

async function allocate(pool) {
	const state = stateFor(pool);
	const refs = {
		client: [],
		hook: [],
		entry: [],
		timer: [],
		holder: [],
		method: []
	};
	for (let i = 1; i <= 2000; i++) {
		const client = await pool.connect();
		const entry = state.entries.get(i);
		assert.equal(entry.timer.hasRef(), false);
		const key = Symbol();
		pool[key] = () => i;
		const objects = {
			client,
			hook: client.release,
			entry,
			timer: entry.timer,
			holder: entry.holder,
			method: pool[key]
		};
		for (const [name, obj] of Object.entries(objects))
			refs[name].push(new WeakRef(obj));
		delete pool[key];
		client.release();
		assert(!state.clients.has(client));
		assert.equal(state.entries.size, 0);
	}
	return refs;
}

async function churn() {
	const pool = wrapPool(fixture());
	const refs = await allocate(pool);
	const remaining = {};
	for (const [key, list] of Object.entries(refs))
		remaining[key] = await survivors(list);
	(await pool.connect()).release();
	pool.end();
	return { each: refs.client.length, remaining };
}

async function fired() {
	let warnings = 0;
	const pool = wrapPool(fixture(), {
		threshold: 10,
		logger: false,
		onLeak() {
			warnings++;
		}
	});
	const clients = await Promise.all(many(100, () => pool.connect()));
	const entries = stateFor(pool).entries;
	const refs = [...entries.values()].map((e) => new WeakRef(e.timer));
	await delay(80);
	assert.equal(warnings, clients.length);
	const held = entries.size;
	assert(
		[...entries.values()].every(
			(e) => e.timer === undefined && e.holder === undefined
		)
	);
	const timersAlive = await survivors(refs);
	for (const client of clients) client.release();
	assert.equal(entries.size, 0);
	pool.end();
	return { warnings, held, timersAlive, afterRelease: entries.size };
}

async function backlog(mode) {
	const raw = new Pool({
		max: 1,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5000
	});
	const pool =
		mode === 'raw'
			? raw
			: wrapPool(raw, { sampleRate: mode === 'default' ? 1 : 0 });
	const first = await pool.connect();
	// Measure the queue separately so WeakRefs don't contribute to its size.
	const before = await collectedHeap();
	const requests = many(1024, () =>
		pool.connect().then((client) => client.release())
	);
	assert.equal(pool.waitingCount, 1024);
	const queueBytes = (await collectedHeap()) - before;
	first.release();
	await Promise.all(requests);
	const blocker = await pool.connect();
	const refs = [];
	const hooks = [];
	const original = Error.captureStackTrace;
	let pending;
	try {
		Error.captureStackTrace = function (holder, boundary) {
			if (boundary?.name === 'gasketConnect') refs.push(new WeakRef(holder));
			original(holder, boundary);
		};
		pending = many(1024, () =>
			pool.connect().then((client) => {
				hooks.push(new WeakRef(client.release));
				client.release();
			})
		);
	} finally {
		Error.captureStackTrace = original;
	}
	const waiting = pool.waitingCount;
	const tracked = stateFor(pool)?.entries.size;
	const queuedHolders = await survivors(refs);
	assert.equal(waiting, 1024);
	blocker.release();
	await Promise.all(pending);
	assert.equal(pool.waitingCount, 0);
	assert.equal(pool.idleCount, 1);
	const drained = stateFor(pool)?.entries.size;
	const releasedHolders = await survivors(refs);
	const idleReleases = await survivors(hooks);
	await raw.query('select 1');
	const replacedReleases = await survivors(hooks);
	await pool.end();
	return {
		mode,
		queueBytes,
		waiting,
		tracked,
		queuedHolders,
		drained,
		releasedHolders,
		idleReleases,
		replacedReleases
	};
}

async function heldContext(storage, mode) {
	let ref;
	const pool = storage.run({}, () => {
		ref = new WeakRef(storage.getStore());
		if (mode === 'raw') return fixture();
		return wrapPool(fixture(), mode === 'hook' ? { onLeak() {} } : undefined);
	});
	(await pool.connect()).release();
	const afterRelease = await survivors([ref]);
	pool.end();
	const afterEnd = await survivors([ref]);
	assert.equal(stateFor(pool)?.ended, mode === 'raw' ? undefined : true);
	return { ref, afterRelease, afterEnd };
}

async function setupContext(mode) {
	const storage = new AsyncLocalStorage();
	const { ref, afterRelease, afterEnd } = await heldContext(storage, mode);
	const dropped = await survivors([ref]);
	storage.disable();
	return { mode, afterRelease, afterEnd, dropped };
}

async function main() {
	const start = Date.now();
	const marker = execFileSync(
		process.execPath,
		[
			'-e',
			`
		const {wrapPool} = require(process.env.BUILD);
		const pool = wrapPool({connect: async () => ({release() {}})}, {threshold:60000});
		pool.connect().then(() => console.log('acquired'));
	`
		],
		{ encoding: 'utf8', timeout: 3000 }
	).trim();
	assert.equal(marker, 'acquired');
	const exitMs = Date.now() - start;
	const queues = [];
	for (const mode of ['raw', 'noStack', 'default'])
		queues.push(await backlog(mode));
	console.log(
		JSON.stringify({
			exitMs,
			queues,
			capacity: await capacity(),
			churn: await churn(),
			fired: await fired(),
			setupContext: [
				await setupContext('raw'),
				await setupContext('default'),
				await setupContext('hook')
			]
		})
	);
}
main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
