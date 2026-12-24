'use strict';

// Only retention and resource checks use this in-memory build with a state reader.
// Timed benchmarks load the unmodified public package.
const { readFileSync } = require('node:fs');
const source = readFileSync(process.env.BUILD, 'utf8');
const load = new Function(
	'require',
	'exports',
	source + '\nexports.stateFor = pool => pools.get(pool);'
);
load(require, exports);

// Keep the audit probes checking both representations, including promotion.
const stateFor = exports.stateFor;
exports.stateFor = (pool) => {
	const state = stateFor(pool);
	if (!state?.small) return state;
	return {
		get nextId() {
			return state.nextId;
		},
		get ended() {
			return state.ended;
		},
		clients: state.clients,
		entries: {
			get size() {
				return (state.small?.length ?? 0) + state.entries.size;
			},
			get(id) {
				return state.small?.find((e) => e.id === id) ?? state.entries.get(id);
			},
			values() {
				return (state.small ?? state.entries).values();
			}
		}
	};
};
