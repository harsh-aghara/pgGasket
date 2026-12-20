'use strict';

const { mkdirSync, writeFileSync } = require('node:fs');

mkdirSync('dist/esm', { recursive: true });
writeFileSync('dist/esm/package.json', '{"type":"module"}\n');
// Both entry points must use the same pool registry and diagnostics.
writeFileSync(
	'dist/esm/index.js',
	"export { wrapPool } from '../cjs/index.js';\n"
);
