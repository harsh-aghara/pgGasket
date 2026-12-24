'use strict';
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
const { MockPool } = require('../../test/fixtures/mock-pool.cjs');
const { performance: clock } = require('node:perf_hooks');
const { wrapPool } = require(process.env.BUILD);
const raw = new MockPool();
const wrapped = wrapPool(raw, { sampleRate: 0 });
const key = {},
	map = new Map(),
	weak = new WeakMap();
const storage = new AsyncLocalStorage(),
	observer = AsyncResource.bind(() => 42);
const noop = () => {};
const obj = {
	m() {
		return 42;
	}
};
const proxy = new Proxy(obj, { get: (t, k) => Reflect.get(t, k, t) });
const method = new Proxy(obj.m, { apply: (f, t, a) => Reflect.apply(f, t, a) });
let sink;
function timed(name, fn, n = 300000) {
	for (let i = 0; i < 10000; i++) sink = fn(i);
	const start = clock.now();
	for (let i = 0; i < n; i++) sink = fn(i);
	console.log(
		JSON.stringify({ name, n, ns: ((clock.now() - start) * 1e6) / n })
	);
}
function depth(n, fn) {
	return n ? depth(n - 1, fn) : fn();
}
function capture() {
	const h = {};
	Error.captureStackTrace(h, capture);
	return h;
}
function preset() {
	const h = { stack: undefined };
	Error.captureStackTrace(h, preset);
	return h;
}
function bare() {
	const h = Object.create(null);
	Error.captureStackTrace(h, bare);
	return h;
}
function forward(...args) {
	return Reflect.apply(obj.m, obj, args);
}
async function main() {
	await Promise.resolve();
	timed('call', () => obj.m());
	timed('get proxy', () => proxy.m());
	timed('apply proxy', () => method());
	timed('reflect', () => Reflect.apply(Reflect.get(obj, 'm', obj), obj, []));
	timed('rest', () => forward(1, 2, 3));
	timed('descriptor', () => Object.getOwnPropertyDescriptor(obj, 'm'));
	timed('pool get', () => wrapped.connect);
	timed('clock', () => clock.now());
	timed('entry', (i) => ({
		id: i,
		client: key,
		holder: undefined,
		started: 0,
		phase: 'waiting',
		timer: undefined
	}));
	timed(
		'closure',
		(i) =>
			function release() {
				return i;
			}
	);
	timed('map', (i) => {
		map.set(i, key);
		const x = map.get(i);
		map.delete(i);
		return x;
	});
	timed('weak', (i) => {
		weak.set(key, i);
		const x = weak.get(key);
		weak.delete(key);
		return x;
	});
	timed('fresh weak key', (i) => weak.set(() => i, i));
	timed('timer', () => clearTimeout(setTimeout(noop, 5000)));
	timed('timer unref', () => clearTimeout(setTimeout(noop, 5000).unref()));
	timed('bound observer', () => observer());
	timed('ALS timer', () =>
		storage.run(key, () => clearTimeout(setTimeout(noop, 5000).unref()))
	);
	storage.disable();
	timed('holder', () => ({}));
	for (const d of [0, 4, 20]) {
		for (const f of [capture, preset, bare, () => new Error()])
			timed((f.name || 'error') + d, () => depth(d, f), 30000);
	}
	timed('format', () => capture().stack, 20000);
	for (const chain of [false, true]) {
		const start = clock.now();
		for (let i = 0; i < 200000; i++) {
			const p = Promise.resolve(key);
			sink = await (chain ? p.then((x) => x) : p);
		}
		console.log(
			JSON.stringify({
				name: chain ? 'chain' : 'await',
				ns: (clock.now() - start) * 5
			})
		);
	}
	if (sink !== key) throw Error();
}
main();
