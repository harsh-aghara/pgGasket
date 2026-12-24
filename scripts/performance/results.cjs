'use strict';
// Turn the local summary into the two tables shown in docs/performance.
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const [header, ...lines] = readFileSync(process.argv[2], 'utf8')
	.trim()
	.split('\n');
const columns = header.split('\t');
const rows = lines.map((line) => {
	const values = line.split('\t');
	return Object.fromEntries(columns.map((key, i) => [key, values[i]]));
});

function value(task, mode, metric, digits = 2) {
	const row = rows.find((r) => r[columns[0]] === task && r.mode === mode);
	const n = Number(row?.[metric]);
	if (!row?.[metric] || !Number.isFinite(n))
		throw new Error(`Missing ${metric} for ${task} ${mode}`);
	assert.equal(
		Number(row.runs),
		metric === 'cpuUsPerOp' ? 4 : 12,
		`Incomplete rounds for ${task} ${mode}`
	);
	return n.toLocaleString('en-US', {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits
	});
}

console.log('| Metric | Raw pg | Default | `sampleRate: 0` |');
console.log('| --- | ---: | ---: | ---: |');
for (const [label, task, metric, digits] of [
	['Acquisition p50 (µs)', 'checkout/1/4/65536', 'latencyUs.acquire.p50'],
	['Release p50 (µs)', 'checkout/1/4/65536', 'latencyUs.release.p50'],
	['Indexed reads/s', 'read/4/4/16384', 'opsPerSec', 0],
	['Read-only transactions/s', 'transaction/4/4/4096', 'opsPerSec', 0]
]) {
	const cells = ['raw', 'new', 'new0'].map((mode) =>
		value(task, mode, metric, digits)
	);
	console.log(`| ${label} | ${cells.join(' | ')} |`);
}
console.log('\n| Stack sampling | Node CPU per cycle (µs) |');
console.log('| --- | ---: |');
for (const rate of [null, 0, 1, 5, 10, 25, 50, 100]) {
	const mode = rate === null ? 'raw' : 'new' + rate / 100;
	const label = rate === null ? 'Raw pg' : rate + '%';
	const cpu = value('checkout/1/4/32768', mode, 'cpuUsPerOp');
	console.log(`| ${label} | ${cpu} |`);
}
