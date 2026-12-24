'use strict';
// Separate deterministic diagnostic experiment. The in-memory build receives
// a local timer and clock so warning formatting can be timed without sleep.
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { performance: clock } = require('node:perf_hooks');
const [build, countArg, occupancy] = process.argv.slice(2);
const count = Number(countArg || 32768);
let now = 0;
let timers = [];
const real = occupancy && Number(occupancy) < 128;
const gasket = real ? require(process.env.BUILD) : {};
const source = readFileSync(process.env.BUILD, 'utf8');
if (!real)
	new Function('require', 'exports', 'setTimeout', 'clearTimeout', source)(
		(key) =>
			key === 'node:perf_hooks'
				? { performance: { now: () => now } }
				: require(key),
		gasket,
		(fire, ms) => {
			assert.equal(ms, 5);
			timers.push(fire);
			return timer;
		},
		() => {}
	);
const timer = { unref() {} };
function sample(slots, warn, text) {
	let warnings = 0,
		logs = 0,
		released = 0;
	const clients = Array.from({ length: slots }, () => ({}));
	const pool = gasket.wrapPool(
		{
			connect(cb, i) {
				const c = clients[i];
				c.release = () => {
					released++;
				};
				return cb(null, c, c.release);
			}
		},
		{
			sampleRate: 0,
			threshold: 5,
			onLeak() {
				warnings++;
			},
			logger: text
				? () => {
						logs++;
					}
				: false
		}
	);
	const done = (_err, c, release) => release;
	const releases = [];
	function batch() {
		for (let i = 0; i < slots; i++) releases[i] = pool.connect(done, i);
		if (!real) assert.equal(timers.length, slots);
		if (warn) {
			now += 5;
			for (const fire of timers) fire();
		}
		timers = [];
		for (let i = 0; i < slots; i++) releases[i]();
	}
	const batches = Math.ceil(count / slots);
	const warm = Math.ceil((occupancy ? 65536 : 8192) / slots);
	for (let i = 0; i < warm; i++) batch();
	const start = clock.now();
	for (let i = 0; i < batches; i++) batch();
	const wallMs = clock.now() - start;
	assert.equal(released, (warm + batches) * slots);
	assert.equal(warnings, warn ? released : 0);
	assert.equal(logs, text ? warnings * 2 : 0);
	console.log(
		JSON.stringify({
			build,
			slots,
			warn,
			text,
			logs,
			warnings,
			n: batches * slots,
			us: (wallMs * 1000) / (batches * slots)
		})
	);
}
if (occupancy) sample(Number(occupancy), !real, !real);
else {
	for (const slots of [1, 4, 16, 17, 64]) sample(slots, false, false);
	sample(128, true, false);
	sample(128, true, true);
}
