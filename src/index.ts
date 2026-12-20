import { AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export interface LeakInfo {
	// Unique checkout identifier.
	id: number;
	// Milliseconds the checkout has been held so far.
	held: number;
	// Configured leak threshold in milliseconds.
	threshold: number;
	// Formatted stack trace if sampled and available.
	stack?: string;
	/** Each count is null if the pool cannot provide a valid reading. */
	pool: {
		total: number | null;
		idle: number | null;
		waiting: number | null;
	};
}

export type WarningLogger =
	| ((message: string) => void)
	| { warn: (message: string, ...args: unknown[]) => unknown };

export interface GasketOptions {
	// Milliseconds a checkout may be held before a warning. Default: 5000.
	threshold?: number;
	// Fraction of checkout stacks to capture. Default: 1.
	sampleRate?: number;
	// Custom logger or function for warning messages, or false to suppress text warnings. Default: console.warn.
	logger?: WarningLogger | false;
	// Optional callback invoked with structured data when a connection leak is detected.
	onLeak?: (info: LeakInfo) => void;
}

type Callable = (this: unknown, ...args: unknown[]) => unknown;
type PoolLike = { connect: Callable };
type ClientLike = { release?: Callable };
type StackHolder = { stack?: unknown };
type Entry = {
	id: number;
	client: ClientLike;
	holder?: StackHolder;
	started: number;
	phase: 'waiting' | 'reporting' | 'warned';
	releasedAfter?: number;
	timer?: ReturnType<typeof setTimeout>;
};
type Logger = false | ((message: string) => void);
type ResolvedConfig = {
	threshold: number;
	sampleRate: number;
	logger?: Logger;
	onLeak?: (info: LeakInfo) => void;
};
type State = {
	pool: PoolLike;
	proxy: PoolLike;
	config: ResolvedConfig;
	nextId: number;
	entries: Map<number, Entry>;
	clients: WeakMap<ClientLike, number>;
	ended: boolean;
};

const pools = new WeakMap<object, State>();
const originalReleases = new WeakMap<Callable, Callable>();
const runtimeDiagnostics = new Set<string>();
const MAX_TIMER_DELAY = 2_147_483_647;
const MAX_ENTRIES = 1_000;

// Wrap a node-postgres-compatible pool and warn about long-held checkouts.
export function wrapPool<T extends object>(
	pool: T,
	options?: GasketOptions
): T {
	try {
		return createProxy(pool, options);
	} catch (error) {
		runtimeDiagnostic('pool setup', error);
		return pool;
	}
}

function createProxy<T extends object>(pool: T, options?: GasketOptions): T {
	const previous = pools.get(pool);
	if (previous && options === undefined) return previous.proxy as T;

	/* Binding only the observer keeps pending promises from retaining request contexts. */
	const observe = AsyncResource.bind(observeRejection, 'pg-gasket:observer');
	const logger = resolveLogger(options, observe);
	if (previous) {
		configurationDiagnostic(
			'pool is already wrapped; options were ignored',
			logger
		);
		return previous.proxy as T;
	}
	if (
		!pool ||
		typeof pool !== 'object' ||
		!isCallable(Reflect.get(pool, 'connect'))
	) {
		configurationDiagnostic(
			'pool must be an object with a connect function',
			logger
		);
		return pool;
	}

	const raw = pool as T & PoolLike;
	const config = resolveOptions(options, logger, observe);
	const connect = cachedMethod(
		(original) =>
			function gasketConnect(this: unknown, ...args: unknown[]) {
				const owner = receiverState(this, state);
				if (!owner || owner.ended)
					return Reflect.apply(original, owner?.pool ?? this, args);
				const holder = sampleStack(owner.config.sampleRate, gasketConnect);
				return acquire(owner, original, args, holder);
			}
	);
	const end = cachedMethod(
		(original) =>
			function gasketEnd(this: unknown, ...args: unknown[]) {
				const owner = receiverState(this, state);
				if (owner) cleanupState(owner);
				return invoke(original, owner?.pool ?? this, args, owner ?? state);
			}
	);
	const method = cachedMethod(
		(original) =>
			new Proxy(original, {
				apply(target, receiver, args) {
					const owner = receiverState(receiver, state);
					return invoke(target, owner?.pool ?? receiver, args, owner ?? state);
				}
			})
	);

	const proxy = new Proxy(raw, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (
				!isCallable(value) ||
				key === 'constructor' ||
				key === 'Client' ||
				key === 'Promise'
			)
				return value;
			const descriptor = Object.getOwnPropertyDescriptor(target, key);
			if (descriptor?.configurable === false && descriptor.writable === false) {
				/* Proxy invariants forbid replacing a fixed own property. */
				return value;
			}
			if (key === 'connect') return connect(value);
			if (key === 'end') return end(value);
			return method(value);
		}
	});
	const state: State = {
		pool: raw,
		proxy,
		config,
		nextId: 1,
		entries: new Map(),
		clients: new WeakMap(),
		ended: false
	};
	pools.set(raw, state);
	pools.set(proxy, state);
	const descriptor = Object.getOwnPropertyDescriptor(raw, 'connect');
	if (descriptor?.configurable === false && descriptor.writable === false)
		configurationDiagnostic(
			'fixed pool.connect cannot be instrumented',
			logger
		);
	return proxy;
}

function isCallable(value: unknown): value is Callable {
	return typeof value === 'function';
}

/* Looking up the method at call time would recurse into a decorator that saved it. */
function cachedMethod(wrap: (original: Callable) => Callable) {
	const cache = new WeakMap<Callable, Callable>();
	return (original: Callable): Callable => {
		let method = cache.get(original);
		if (!method) {
			method = wrap(original);
			cache.set(original, method);
		}
		return method;
	};
}

function receiverState(receiver: unknown, fallback: State): State | undefined {
	if (receiver == null || receiver === fallback.proxy) return fallback;
	/* Tracking raw receivers would also count pg's internal pool.query() checkouts. */
	if (typeof receiver === 'object') {
		const owner = pools.get(receiver);
		if (owner?.proxy === receiver) return owner;
	}
	return undefined;
}

function invoke(
	original: Callable,
	receiver: unknown,
	args: unknown[],
	owner: State
): unknown {
	const result = Reflect.apply(original, receiver, args);
	return result === owner.pool ? owner.proxy : result;
}

function acquire(
	state: State,
	original: Callable,
	args: unknown[],
	holder?: StackHolder
): unknown {
	const callback = args[0];
	if (typeof callback === 'function') {
		args[0] = function gasketCallback(this: unknown, ...values: unknown[]) {
			const [error, client] = values;
			if (!error && client) {
				const release = instrument(client as ClientLike, holder, state);
				if (release && values.length >= 3) values[2] = release;
			}
			return Reflect.apply(callback, this, values);
		};
		return Reflect.apply(original, state.pool, args);
	}

	const result = Reflect.apply(original, state.pool, args) as
		PromiseLike<ClientLike> | null | undefined;
	let then;
	try {
		then = result?.then;
	} catch (error) {
		runtimeDiagnostic('then inspection', error);
		return result;
	}
	if (typeof then !== 'function') return result;
	return Reflect.apply(then, result, [
		(client: ClientLike) => {
			instrument(client, holder, state);
			return client;
		}
	]);
}

type Observer = typeof observeRejection;

function readOption<K extends keyof GasketOptions>(
	options: GasketOptions | undefined,
	key: K
): GasketOptions[K] | undefined {
	try {
		return options?.[key];
	} catch (error) {
		runtimeDiagnostic('configuration', error);
		return undefined;
	}
}

function resolveLogger(
	options: GasketOptions | undefined,
	observe: Observer
): Logger | undefined {
	const logger = readOption(options, 'logger');
	if (logger === false || logger === undefined) return logger;
	try {
		if (typeof logger === 'function')
			return (message) => observe(logger(message), 'warning output');
		const warn = logger?.warn;
		if (typeof warn === 'function')
			return (message) =>
				observe(Reflect.apply(warn, logger, [message]), 'warning output');
	} catch (error) {
		runtimeDiagnostic('configuration', error);
		return undefined;
	}
	configurationDiagnostic(
		'logger must be a function, an object with a warn method, or false; console.warn was used'
	);
	return undefined;
}

function resolveOptions(
	options: GasketOptions | undefined,
	logger: Logger | undefined,
	observe: Observer
): ResolvedConfig {
	const config: ResolvedConfig = { threshold: 5_000, sampleRate: 1, logger };
	if (options == null) return Object.freeze(config);
	if (typeof options !== 'object' || Array.isArray(options)) {
		configurationDiagnostic(
			'options must be an object; defaults were used',
			logger
		);
		return Object.freeze(config);
	}
	for (const key of Object.keys(options)) {
		if (
			key !== 'threshold' &&
			key !== 'sampleRate' &&
			key !== 'logger' &&
			key !== 'onLeak'
		)
			configurationDiagnostic(`unknown option "${key}" was ignored`, logger);
	}
	const threshold = readOption(options, 'threshold');
	if (threshold !== undefined) {
		if (!Number.isFinite(threshold) || threshold <= 0) {
			configurationDiagnostic(
				'threshold must be a positive finite number; 5000 was used',
				logger
			);
		} else {
			config.threshold = Math.min(threshold, MAX_TIMER_DELAY);
			if (threshold !== config.threshold)
				configurationDiagnostic(
					`threshold was clamped to ${config.threshold}`,
					logger
				);
		}
	}
	const sampleRate = readOption(options, 'sampleRate');
	if (sampleRate !== undefined) {
		if (!Number.isFinite(sampleRate)) {
			configurationDiagnostic(
				'sampleRate must be a finite number; 1 was used',
				logger
			);
		} else {
			config.sampleRate = Math.max(0, Math.min(1, sampleRate));
			if (sampleRate !== config.sampleRate)
				configurationDiagnostic(
					`sampleRate was clamped to ${config.sampleRate}`,
					logger
				);
		}
	}
	const onLeak = readOption(options, 'onLeak');
	if (typeof onLeak === 'function') {
		config.onLeak = (info) => observe(onLeak(info), 'onLeak callback');
	} else if (onLeak !== undefined) {
		configurationDiagnostic(
			'onLeak must be a function; it was ignored',
			logger
		);
	}
	return Object.freeze(config);
}

function cleanupState(state: State): void {
	state.ended = true;
	for (const entry of state.entries.values()) {
		state.clients.delete(entry.client);
		try {
			if (entry.timer !== undefined) clearTimeout(entry.timer);
		} catch (error) {
			runtimeDiagnostic('pool cleanup', error);
		}
	}
	state.entries.clear();
}

function instrument(
	client: ClientLike,
	holder: StackHolder | undefined,
	state: State
): Callable | undefined {
	try {
		if (state.ended) return undefined;
		const current = client.release;
		if (typeof current !== 'function')
			throw new TypeError('client.release is not a function');
		/* Adapters that reuse client.release would otherwise accumulate nested hooks. */
		const original = originalReleases.get(current);
		if (original && state.clients.has(client)) return current;
		const release = original ?? current;
		const descriptor = Object.getOwnPropertyDescriptor(client, 'release');
		if (descriptor && descriptor.writable === false)
			throw new TypeError('client.release is not writable');

		let id: number | undefined;
		const hookedRelease: Callable = function gasketRelease(
			this: unknown,
			...args: unknown[]
		): unknown {
			let entry: Entry | undefined;
			let held: number | undefined;
			try {
				entry = clearEntry(state, id);
				if (entry && entry.phase !== 'waiting') held = elapsed(entry);
			} catch (error) {
				runtimeDiagnostic('release bookkeeping', error);
			}

			const result = Reflect.apply(release, this, args);
			/* A returned promise can still reject, so only pg's void return confirms release. */
			if (entry && held !== undefined && result === undefined) {
				if (entry.phase === 'reporting') entry.releasedAfter = held;
				else releaseNote(state, entry.id, held);
			}
			return result;
		};
		try {
			if (
				!Reflect.set(client, 'release', hookedRelease) ||
				client.release !== hookedRelease
			) {
				throw new TypeError('client.release cannot be replaced');
			}
			id = register(state, client, holder);
			if (id === undefined) return undefined;
			originalReleases.set(hookedRelease, release);
			return hookedRelease;
		} finally {
			if (id === undefined && client.release === hookedRelease)
				Reflect.set(client, 'release', current);
		}
	} catch (error) {
		runtimeDiagnostic('checkout instrumentation', error);
		return undefined;
	}
}

function register(
	state: State,
	client: ClientLike,
	holder: StackHolder | undefined
): number | undefined {
	if (state.ended) return undefined;
	const oldId = state.clients.get(client);
	if (oldId) clearEntry(state, oldId);
	if (state.entries.size >= MAX_ENTRIES) {
		if (!runtimeDiagnostics.has('checkout entry cap'))
			runtimeDiagnostic(
				'checkout entry cap',
				new RangeError('entry cap reached')
			);
		return undefined;
	}
	const id = state.nextId++;
	const entry: Entry = {
		id,
		client,
		holder,
		started: performance.now(),
		phase: 'waiting'
	};
	state.entries.set(id, entry);
	try {
		state.clients.set(client, id);
		schedule(state, entry, state.config.threshold);
	} catch (error) {
		clearEntry(state, id);
		runtimeDiagnostic('timer creation', error);
		return undefined;
	}
	return id;
}

function clearEntry(state: State, id: number | undefined): Entry | undefined {
	if (!id) return;
	const entry = state.entries.get(id);
	if (!entry) return;
	state.entries.delete(id);
	if (state.clients.get(entry.client) === id)
		state.clients.delete(entry.client);
	if (entry.timer !== undefined) clearTimeout(entry.timer);
	return entry;
}

function schedule(state: State, entry: Entry, delay: number): void {
	const { id } = entry;
	entry.timer = setTimeout(() => reportLeak(state, id), Math.ceil(delay));
	entry.timer.unref?.();
}

function releaseNote(state: State, id: number, held: number): void {
	safeWarn(
		`pg-gasket: checkout ${id} released after ${held}ms`,
		state.config.logger
	);
}

function reportLeak(state: State, id: number): void {
	const entry = state.entries.get(id);
	if (!entry || entry.phase !== 'waiting') return;
	/* Even after firing, a timeout can retain the request's AsyncLocalStorage store. */
	entry.timer = undefined;
	try {
		const { threshold, logger, onLeak } = state.config;
		const duration = performance.now() - entry.started;
		if (duration < threshold) {
			schedule(state, entry, threshold - duration);
			return;
		}
		entry.phase = 'reporting';
		const held = Math.floor(duration);
		const stack = readStack(entry.holder);
		entry.holder = undefined;
		const counts = poolCounts(state.pool);
		const { total, idle, waiting } = counts;
		try {
			onLeak?.({ id, held, threshold, stack, pool: counts });
		} catch (error) {
			runtimeDiagnostic('onLeak callback', error);
		}

		safeWarn(
			[
				'pg-gasket: possible connection leak',
				`checkout: ${id}`,
				`held: ${held}ms`,
				`threshold: ${threshold}ms`,
				stack || 'stack: unavailable',
				`pool: total=${total ?? 'unavailable'}, idle=${idle ?? 'unavailable'}, waiting=${waiting ?? 'unavailable'}`
			].join('\n'),
			logger
		);
		entry.phase = 'warned';
		/* A release inside onLeak must not log its follow-up before the warning. */
		if (entry.releasedAfter !== undefined)
			releaseNote(state, id, entry.releasedAfter);
	} catch (error) {
		clearEntry(state, id);
		runtimeDiagnostic('timer callback', error);
	}
}

function sampleStack(
	sampleRate: number,
	boundary: (...args: unknown[]) => unknown
): StackHolder | undefined {
	try {
		if (sampleRate === 0 || (sampleRate < 1 && Math.random() >= sampleRate))
			return undefined;
		const holder: StackHolder = {};
		Error.captureStackTrace(holder, boundary);
		return holder;
	} catch (error) {
		runtimeDiagnostic('stack capture', error);
		return undefined;
	}
}

function readStack(holder: StackHolder | undefined): string | undefined {
	try {
		if (!holder || typeof holder.stack !== 'string') return undefined;
		const frames = holder.stack
			.split('\n')
			.filter((line) => /^\s*at\s/.test(line));
		return frames.length ? `stack:\n${frames.join('\n')}` : undefined;
	} catch (error) {
		runtimeDiagnostic('stack formatting', error);
		return undefined;
	}
}

function poolCounts(pool: PoolLike): LeakInfo['pool'] {
	return {
		total: readPoolCount(pool, 'totalCount'),
		idle: readPoolCount(pool, 'idleCount'),
		waiting: readPoolCount(pool, 'waitingCount')
	};
}

function readPoolCount(
	pool: PoolLike,
	key: 'totalCount' | 'idleCount' | 'waitingCount'
): number | null {
	try {
		const value: unknown = Reflect.get(pool, key);
		return typeof value === 'number' &&
			Number.isSafeInteger(value) &&
			value >= 0
			? value
			: null;
	} catch (error) {
		runtimeDiagnostic('pool counts', error);
		return null;
	}
}

function elapsed(entry: Entry): number {
	return Math.floor(performance.now() - entry.started);
}

/* A shared pending promise would otherwise accumulate handlers on every warning. */
const pending = {
	'onLeak callback': new WeakSet<object>(),
	'warning output': new WeakSet<object>()
};

function observeRejection(
	result: unknown,
	category: keyof typeof pending
): void {
	if (
		result === null ||
		(typeof result !== 'object' && typeof result !== 'function')
	)
		return;
	const seen = pending[category];
	if (seen.has(result)) return;
	seen.add(result);
	void Promise.resolve(result).then(
		() => seen.delete(result),
		(error: unknown) => {
			seen.delete(result);
			runtimeDiagnostic(category, error);
		}
	);
}

function safeWarn(message: string, logger?: Logger): void {
	if (logger === false) return;
	try {
		if (logger) logger(message);
		else console.warn(message);
	} catch (error) {
		runtimeDiagnostic('warning output', error);
	}
}

function configurationDiagnostic(problem: string, logger?: Logger): void {
	safeWarn(`pg-gasket: configuration: ${problem}`, logger);
}

function runtimeDiagnostic(category: string, error: unknown): void {
	if (runtimeDiagnostics.has(category)) return;
	runtimeDiagnostics.add(category);
	try {
		const name = error instanceof Error ? error.name : 'Error';
		console.warn(`pg-gasket: internal ${category} failure (${name})`);
	} catch {
		// ignore
	}
}
