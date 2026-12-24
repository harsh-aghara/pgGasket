import { AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export interface LeakInfo {
	id: number;
	held: number;
	threshold: number;
	stack?: string;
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
	threshold?: number;
	sampleRate?: number;
	logger?: WarningLogger | false;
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
	small: Entry[] | undefined;
	entries: Map<number, Entry>;
	clients: WeakMap<ClientLike, number>;
	ended: boolean;
};

const pools = new WeakMap<object, State>();
const originalReleases = new WeakMap<Callable, Callable>();
const runtimeDiagnostics = new Set<string>();
const MAX_TIMER_DELAY = 2_147_483_647;
const MAX_ENTRIES = 1_000;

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
				/* A separate capture helper adds a frame for V8 to walk on every sample. */
				const { sampleRate } = owner.config;
				let holder: StackHolder | undefined;
				try {
					if (
						sampleRate === 1 ||
						(sampleRate > 0 && Math.random() < sampleRate)
					) {
						holder = {};
						Error.captureStackTrace(holder, gasketConnect);
					}
				} catch (error) {
					holder = undefined;
					runtimeDiagnostic('stack capture', error);
				}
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
		small: [],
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
	if (isCallable(callback)) {
		args[0] = wrapCallback(callback, state, holder);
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

/* Keep the consumer callback out of the Promise fulfillment closure.
 * In particular, an unusual non-function argument may be a large object. */
function wrapCallback(
	callback: Callable,
	state: State,
	holder: StackHolder | undefined
): Callable {
	return function gasketCallback(this: unknown, ...values: unknown[]) {
		const client = values[1];
		if (!values[0] && client) {
			const release = instrument(client as ClientLike, holder, state);
			if (release && values.length >= 3) values[2] = release;
		}
		return Reflect.apply(callback, this, values);
	};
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
	if (logger === false && !config.onLeak) config.sampleRate = 0;
	return Object.freeze(config);
}

/* Most pools have few simultaneous borrowers. A short dense list avoids
 * allocating hash table storage on every insert/delete cycle. Promote
 * once to keep lookup bounded even when the pool grows to the cap. */
const SMALL_LIMIT = 16;

function checkoutId(state: State, client: ClientLike): number | undefined {
	if (!state.small) return state.clients.get(client);
	for (const entry of state.small) {
		if (entry.client === client) return entry.id;
	}
	return undefined;
}

function track(state: State, entry: Entry): void {
	if (state.small) {
		if (state.small.length < SMALL_LIMIT) {
			state.small.push(entry);
			return;
		}
		for (const active of state.small) {
			state.entries.set(active.id, active);
			state.clients.set(active.client, active.id);
		}
		state.small = undefined;
	}
	state.entries.set(entry.id, entry);
	state.clients.set(entry.client, entry.id);
}

function cleanupState(state: State): void {
	state.ended = true;
	for (const entry of state.small?.slice() ?? state.entries.values()) {
		if (!state.small) state.clients.delete(entry.client);
		try {
			if (entry.timer !== undefined) clearTimeout(entry.timer);
		} catch (error) {
			runtimeDiagnostic('pool cleanup', error);
		}
	}
	if (state.small) state.small.length = 0;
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
		if (original && checkoutId(state, client)) return current;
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
	const oldId = checkoutId(state, client);
	if (oldId) clearEntry(state, oldId);
	if (!state.small && state.entries.size >= MAX_ENTRIES) {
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
		phase: 'waiting',
		timer: undefined
	};
	try {
		track(state, entry);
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
	let entry: Entry | undefined;
	const list = state.small;
	if (list) {
		for (let i = 0; i < list.length; i++) {
			if (list[i].id !== id) continue;
			entry = list[i];
			/* Only IDs escape. Remove without a hole or a splice result. */
			list[i] = list[list.length - 1];
			list.pop();
			break;
		}
		if (!entry) return;
	} else {
		entry = state.entries.get(id);
		if (!entry) return;
		state.entries.delete(id);
		if (state.clients.get(entry.client) === id)
			state.clients.delete(entry.client);
	}
	if (entry.timer !== undefined) clearTimeout(entry.timer);
	return entry;
}

function schedule(state: State, entry: Entry, delay: number): void {
	const { id } = entry;
	entry.timer = setTimeout(() => reportLeak(state, id), Math.ceil(delay));
	entry.timer.unref?.();
}

function releaseNote(state: State, id: number, held: number): void {
	if (state.config.logger === false) return;
	safeWarn(
		`pg-gasket: checkout ${id} released after ${held}ms`,
		state.config.logger
	);
}

function reportLeak(state: State, id: number): void {
	const entry = state.small
		? state.small.find((item) => item.id === id)
		: state.entries.get(id);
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

		if (logger !== false)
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
		/* A broken console must not turn a diagnostic into an application error. */
	}
}
