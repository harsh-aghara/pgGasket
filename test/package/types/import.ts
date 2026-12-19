import { wrapPool, type GasketOptions, type LeakInfo } from 'pg-gasket';

const options: GasketOptions = {
	threshold: 50,
	sampleRate: 0.5,
	logger: (msg: string) => console.log(msg),
	onLeak: (info: LeakInfo) => {
		const _id: number = info.id;
		const _held: number = info.held;
		const _threshold: number = info.threshold;
		const _stack: string | undefined = info.stack;
		const _total: number | null = info.pool.total;
		const _idle: number | null = info.pool.idle;
		const _waiting: number | null = info.pool.waiting;
	}
};
const pool = {
	connect: async () => ({ release() {} }),
	tag: 'preserved'
};

const wrapped = wrapPool(pool, options);
wrapped.tag.toUpperCase();

const _unavailable: LeakInfo['pool'] = {
	total: null,
	idle: null,
	waiting: null
};

// Both implicit return values and async callbacks must remain valid.
const leaks: LeakInfo[] = [];
wrapPool(pool, { onLeak: (info) => leaks.push(info) });
wrapPool(pool, { onLeak: async (info) => leaks.push(info) });
