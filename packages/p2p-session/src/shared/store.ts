export type Unsubscribe = () => void;
export type Listener<T> = (value: T) => void;
export type Equality<T> = (a: T, b: T) => boolean;

/**
 * Read side of a piece of state.
 *
 * `subscribe` calls the listener at once with the current value, then on every change. This is the
 * Svelte store contract, and React's `useSyncExternalStore` accepts it as well.
 */
export interface Store<T> {
  get(): T;
  subscribe(listener: Listener<T>): Unsubscribe;
}

export class WritableStore<T> implements Store<T> {
  private readonly listeners = new Set<Listener<T>>();
  private value: T;

  constructor(
    initial: T,
    private readonly equals: Equality<T> = Object.is,
  ) {
    this.value = initial;
  }

  get(): T {
    return this.value;
  }

  set(next: T): void {
    if (this.equals(this.value, next)) return;
    this.value = next;
    this.notify();
  }

  update(change: (current: T) => T): void {
    this.set(change(this.value));
  }

  subscribe(listener: Listener<T>): Unsubscribe {
    this.listeners.add(listener);
    deliver(listener, this.value);
    return () => this.listeners.delete(listener);
  }

  asReadonly(): Store<T> {
    return { get: () => this.get(), subscribe: (listener) => this.subscribe(listener) };
  }

  private notify(): void {
    const value = this.value;
    for (const listener of [...this.listeners]) {
      // A listener changed the value again: the nested notification has already told everyone.
      if (!Object.is(this.value, value)) return;
      deliver(listener, value);
    }
  }
}

type ValuesOf<S extends readonly Store<unknown>[]> = { [K in keyof S]: S[K] extends Store<infer V> ? V : never };

/**
 * A store computed from other stores. It follows its sources only while it has subscribers, and
 * returns the same value object for as long as the inputs stay the same (which
 * `useSyncExternalStore` requires).
 */
export function derived<const S extends readonly Store<unknown>[], T>(
  sources: S,
  compute: (...values: ValuesOf<S>) => T,
  equals: Equality<T> = Object.is,
): Store<T> {
  return new DerivedStore(sources, compute as (...values: unknown[]) => T, equals);
}

class DerivedStore<T> implements Store<T> {
  private readonly listeners = new Set<Listener<T>>();
  private sourceSubscriptions: Unsubscribe[] = [];
  private inputs: unknown[] | null = null;
  private value!: T;

  constructor(
    private readonly sources: readonly Store<unknown>[],
    private readonly compute: (...values: unknown[]) => T,
    private readonly equals: Equality<T>,
  ) {}

  get(): T {
    if (this.listeners.size === 0) this.refresh();
    return this.value;
  }

  subscribe(listener: Listener<T>): Unsubscribe {
    if (this.listeners.size === 0) this.follow();
    this.listeners.add(listener);
    deliver(listener, this.value);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.unfollow();
    };
  }

  private follow(): void {
    let settingUp = true;
    this.sourceSubscriptions = this.sources.map((source) =>
      source.subscribe(() => {
        // Each source reports its current value on subscribe; one refresh after setup covers them all.
        if (!settingUp && this.refresh()) this.notify();
      }),
    );
    settingUp = false;
    this.refresh();
  }

  private unfollow(): void {
    for (const unsubscribe of this.sourceSubscriptions) unsubscribe();
    this.sourceSubscriptions = [];
  }

  /** Returns whether the value changed. */
  private refresh(): boolean {
    const inputs = this.sources.map((source) => source.get());
    const previous = this.inputs;
    if (previous && inputs.every((input, index) => Object.is(input, previous[index]))) return false;
    this.inputs = inputs;
    const next = this.compute(...inputs);
    if (previous && this.equals(this.value, next)) return false;
    this.value = next;
    return true;
  }

  private notify(): void {
    const value = this.value;
    for (const listener of [...this.listeners]) {
      if (!Object.is(this.value, value)) return;
      deliver(listener, value);
    }
  }
}

/** Like `subscribe`, but without the call for the current value: only changes count. */
export function subscribeToChanges<T>(store: Store<T>, listener: Listener<T>): Unsubscribe {
  let subscribing = true;
  const unsubscribe = store.subscribe((value) => {
    if (!subscribing) listener(value);
  });
  subscribing = false;
  return unsubscribe;
}

/** A failing listener must not keep the others from hearing about a change. */
export function deliver<T>(listener: Listener<T>, value: T): void {
  try {
    listener(value);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}
