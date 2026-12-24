'use strict';
// Load generator and server use independent event loops. Fixed-rate times
// start at the planned arrival even when all sockets are busy.
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const {
	monitorEventLoopDelay,
	PerformanceObserver: Observer
} = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { mode, rate, count, task, concurrency, max } = JSON.parse(
	process.argv[2]
);
const offered = task === 'closed' ? 0 : task === 'open' ? 3000 : 24000;
const host = '127.0.0.1';
function summary(values) {
	values.sort();
	const pct = (p) =>
		Math.round(1000 * values[Math.ceil(p * values.length) - 1]);
	return { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
}
async function generate() {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
	const port = Number(process.argv[3]);
	const request = (i, planned) =>
		new Promise((resolve, reject) => {
			const id = ((i * 7919) % 10000) + 1;
			http
				.get({ host, port, path: '/' + id, agent }, (res) => {
					let body = '';
					res.on('data', (c) => {
						body += c;
					});
					res.on('end', () => {
						assert.equal(res.statusCode, 200);
						assert.equal(body, 'item-' + id);
						resolve(performance.now() - planned);
					});
					res.on('error', reject);
				})
				.on('error', reject);
		});
	async function closed(n) {
		const values = new Float64Array(n);
		let next = 0;
		await Promise.all(
			Array.from({ length: concurrency }, async () => {
				while (next < n) {
					const i = next++;
					values[i] = await request(i, performance.now());
				}
			})
		);
		return values;
	}
	await closed(3000);
	process.send('ready');
	await once(process, 'message');
	const start = performance.now();
	let values;
	const dispatch = new Float64Array(count);
	if (offered) {
		const jobs = [];
		for (let i = 0; i < count; i++) {
			const planned = start + (i * 1000) / offered;
			while (performance.now() < planned) await delay(1);
			dispatch[i] = performance.now() - planned;
			jobs.push(request(i, planned));
		}
		values = Float64Array.from(await Promise.all(jobs));
	} else values = await closed(count);
	const wallMs = performance.now() - start;
	process.send({
		offered,
		wallMs,
		opsPerSec: (count * 1000) / wallMs,
		latencyUs: { total: summary(values) },
		dispatchUs: summary(dispatch)
	});
	agent.destroy();
	process.disconnect();
}
async function server() {
	assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);
	const { Pool } = require('pg');
	const raw = new Pool({
		max,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5000
	});
	const pool =
		mode === 'raw'
			? raw
			: require(process.env.BUILD).wrapPool(
					raw,
					rate === 0 ? { sampleRate: 0 } : undefined
				);
	const clients = await Promise.all(
		Array.from({ length: max }, () => raw.connect())
	);
	for (const c of clients) c.release();
	let successful = 0;
	const app = http.createServer(async (req, res) => {
		const id = Number(req.url.slice(1));
		assert(Number.isInteger(id) && id >= 1 && id <= 10000);
		const c = await pool.connect();
		try {
			const result = await c.query('select id,label from item where id=$1', [
				id
			]);
			assert.equal(result.rows[0].id, id);
			res.end(result.rows[0].label);
			successful++;
		} finally {
			c.release();
		}
	});
	app.listen(0, host);
	await once(app, 'listening');
	const child = spawn(
		'taskset',
		[
			'-c',
			process.env.LOAD_CPUS || '8,10',
			process.execPath,
			__filename,
			process.argv[2],
			String(app.address().port)
		],
		{ stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
	);
	const exited = once(child, 'exit');
	function receive() {
		return Promise.race([
			once(child, 'message').then(([msg]) => msg),
			exited.then(() => {
				throw Error('early load generator exit');
			})
		]);
	}
	assert.equal(await receive(), 'ready');
	assert.equal(successful, 3000);
	const loop = monitorEventLoopDelay({ resolution: 1 });
	const gc = { count: 0, ms: 0 };
	const observer = new Observer((list) => {
		for (const entry of list.getEntries()) {
			gc.count++;
			gc.ms += entry.duration;
		}
	});
	loop.enable();
	observer.observe({ entryTypes: ['gc'] });
	const before = process.memoryUsage();
	const elu = performance.eventLoopUtilization();
	const cpu = process.cpuUsage();
	child.send('go');
	const stats = await receive();
	const cpuUs = process.cpuUsage(cpu);
	const utilization = performance.eventLoopUtilization(elu).utilization;
	loop.disable();
	const after = process.memoryUsage();
	observer.disconnect();
	assert.equal((await exited)[0], 0);
	assert.equal(successful, count + 3000);
	assert.equal(raw.waitingCount, 0);
	assert.equal(raw.idleCount, max);
	app.close();
	await pool.end();
	console.log(
		JSON.stringify({
			...stats,
			successful: successful - 3000,
			warmup: 3000,
			cpuUsPerOp: (cpuUs.user + cpuUs.system) / count,
			utilization,
			delayMs: { p99: loop.percentile(99) / 1e6 },
			before,
			after,
			peakKiB: process.resourceUsage().maxRSS,
			gc
		})
	);
}
if (process.argv[3]) generate();
else server();
