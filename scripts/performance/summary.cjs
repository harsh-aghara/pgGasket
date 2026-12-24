'use strict';
// Usage: node summary.cjs core1.jsonl core2.jsonl [matrix.jsonl ...]
// A/A, pilots and experiments must be summarized separately.
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const files = process.argv.slice(2);
assert(files.length);
const groups = new Map();
for (const [index, file] of files.entries()) {
	const lines = readFileSync(file, 'utf8').trim().split('\n');
	for (const line of lines) {
		const row = JSON.parse(line);
		if (row.kind !== 'timing') continue;
		const key = [row.task, row.concurrency, row.max, row.count].join('/');
		if (!groups.has(key)) groups.set(key, new Map());
		const group = groups.get(key);
		if (!group.has(row.mode)) group.set(row.mode, new Map());
		const rounds = group.get(row.mode);
		const pair = index + '-' + row.round;
		assert(!rounds.has(pair));
		rounds.set(pair, row);
	}
}
function median(values) {
	const a = values.slice().sort((x, y) => x - y);
	const mid = Math.floor(a.length / 2);
	return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
function emit(...fields) {
	// Keep the TSV rectangular even when a mode has no paired comparison.
	while (fields.length < columns.length) fields.push('');
	console.log(
		fields
			.map((v) => (typeof v === 'number' ? Number(v.toFixed(3)) : v))
			.map((v) => (v === '' ? 'NA' : v))
			.join('\t')
	);
}
const metrics = [
	'opsPerSec',
	'cpuUsPerOp',
	...['total', 'acquire', 'release'].flatMap((k) =>
		[50, 95, 99].map((p) => 'latencyUs.' + k + '.p' + p)
	),
	'gc.count',
	'gc.ms',
	'delayMs.p99',
	'utilization',
	'peakKiB'
];
const columns = [
	'task/workers/pool/count',
	'mode',
	'runs',
	...metrics,
	'vsRawPct',
	'vsOldPct',
	'pairedMin',
	'pairedMedian',
	'pairedMax',
	'wins',
	'medianLo',
	'medianHi',
	'cpuWins',
	'p99Wins',
	'releaseWins',
	'medianReleaseSavingUs',
	'releaseLo',
	'releaseHi'
];
emit(...columns);
for (const [task, group] of groups) {
	const raw = group.get('raw');
	const compare = [...group.keys()].some((mode) => mode.startsWith('old'));
	const ops = (set) => median(Array.from(set.values(), (v) => v.opsPerSec));
	for (const [mode, set] of group) {
		const old = mode.startsWith('new')
			? group.get('old' + mode.slice(3))
			: null;
		if (compare && mode.startsWith('new')) assert.equal(old?.size, set.size);
		if (raw) assert.equal(raw.size, set.size);
		const values = [...set.values()];
		const paired = [];
		const saved = [];
		let cpuWins = 0,
			tailWins = 0;
		for (const [id, row] of set) {
			if (raw) assert(raw.has(id));
			if (!old) continue;
			const before = old.get(id);
			assert(before);
			if (row.latencyUs.release)
				saved.push(before.latencyUs.release.p50 - row.latencyUs.release.p50);
			paired.push(100 * (row.opsPerSec / before.opsPerSec - 1));
			cpuWins += Number(row.cpuUsPerOp < before.cpuUsPerOp);
			tailWins += Number(row.latencyUs.total.p99 < before.latencyUs.total.p99);
		}
		paired.sort((a, b) => a - b);
		saved.sort((a, b) => a - b);
		emit(
			task,
			mode,
			set.size,
			...metrics.map((key) => {
				const xs = values.map((row) =>
					key.split('.').reduce((o, k) => o?.[k], row)
				);
				return xs.every(Number.isFinite) ? median(xs) : '';
			}),
			raw ? 100 * (ops(set) / ops(raw) - 1) : '',
			...(old
				? [
						100 * (ops(set) / ops(old) - 1),
						paired[0],
						median(paired),
						paired.at(-1),
						paired.filter((v) => v > 0).length,
						paired.length === 12 ? paired[2] : '',
						paired.length === 12 ? paired[9] : '',
						cpuWins,
						tailWins,
						saved.length ? saved.filter((v) => v > 0).length : '',
						saved.length ? median(saved) : '',
						saved.length === 12 ? saved[2] : '',
						saved.length === 12 ? saved[9] : ''
					]
				: [])
		);
	}
}
