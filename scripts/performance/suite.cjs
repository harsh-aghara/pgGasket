'use strict';
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
const { freemem } = require('node:os');
const assert = require('node:assert/strict');
const [stage, baseline, rounds] = process.argv.slice(2);
assert.match(process.env.PGHOST, /^\/tmp\/gasket-opt\.[a-zA-Z0-9]+$/);
const builds = {
	old: baseline && resolve(baseline),
	new: resolve(process.env.CANDIDATE || 'dist/cjs/index.js')
};
function run(file, options, build) {
	assert(freemem() > 512 * 2 ** 20);
	const output = execFileSync(
		process.execPath,
		[
			'--max-old-space-size=192',
			...(options.kind === 'resource' || options.kind === 'soak'
				? ['--expose-gc']
				: []),
			resolve(__dirname, file + '.cjs'),
			JSON.stringify(options)
		],
		{
			env: { ...process.env, BUILD: builds[build] },
			timeout: 120000,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit']
		}
	);
	console.log(JSON.stringify({ ...options, ...JSON.parse(output) }));
}
const trials = Number(rounds || 6);
const cases = ['raw', 'old', 'new', 'old0', 'new0'];
function bench(
	task,
	concurrency,
	count,
	max = 4,
	modes = cases,
	file = 'worker'
) {
	if (!baseline) modes = modes.filter((mode) => !mode.startsWith('old'));
	for (let i = 0; i < trials; i++) {
		const j =
			(Math.floor(i / 2) +
				(stage === 'core' ? Number(process.env.OFFSET || 0) : 0)) %
			modes.length;
		const order = modes.slice(j).concat(modes.slice(0, j));
		if (i % 2) order.reverse();
		for (const mode of order) {
			const rate = mode.slice(3);
			run(
				file,
				{
					kind: 'timing',
					task,
					concurrency,
					count,
					max,
					mode,
					rate: rate ? Number(rate) : undefined,
					round: i + 1
				},
				!baseline || (mode.startsWith('new') && stage !== 'aa') ? 'new' : 'old'
			);
		}
	}
}
if (stage === 'aa') {
	bench('checkout', 1, 49152);
	bench('read', 4, 12288);
} else if (stage === 'focus') {
	bench('checkout', 1, 65536, 4, ['old0', 'new0', 'old', 'new']);
	bench('mock', 1, 100000, 4, ['old0', 'new0']);
} else if (stage === 'core') {
	bench('checkout', 1, 65536);
	bench('read', 4, 16384);
	if (baseline) bench('mock', 1, 100000);
	bench('transaction', 4, 4096);
} else if (stage === 'matrix') {
	for (const [c, k] of [
		[1, 1],
		[4, 2],
		[16, 3]
	]) {
		if (c !== 1) bench('checkout', c, k * 24576);
		if (c !== 4) bench('read', c, k * 4096);
		bench('poolQuery', c, k * 4096);
	}
	bench('callback', 1, 49152);
	bench('mixed', 16, 49152);
	bench('als', 1, 49152);
	bench('deep', 1, 32768);
	bench('read', 64, 12288, 2);
	bench('write', 4, 2048);
} else if (stage === 'rates') {
	const modes = [
		'raw',
		...[0, 0.01, 0.05, 0.1, 0.25, 0.5, 1].flatMap((r) => ['old' + r, 'new' + r])
	];
	bench('checkout', 1, 32768, 4, modes);
} else if (stage === 'confirm') {
	bench('read', 1, 8192, 4, ['raw', 'old0', 'new0']);
} else if (stage === 'http') {
	for (const task of ['closed', 'open', 'overload'])
		bench(task, 8, 10000, 4, cases, 'http');
} else if (stage === 'resources') {
	for (const build of ['old', 'new']) {
		for (const file of ['probes', 'queue', 'queue', 'queue', 'diagnostics'])
			run(file, { kind: 'resource', file, build }, build);
	}
	for (const mode of cases)
		run(
			'worker',
			{
				kind: 'soak',
				mode,
				rate: mode.endsWith('0') ? 0 : undefined,
				concurrency: 16,
				count: 1000000
			},
			mode.startsWith('new') ? 'new' : 'old'
		);
} else throw new Error(stage);
