// Captures iterator primitives before the first cell. Guest code cannot get at
// the native async generator methods, which produce promises even when called
// directly without an explicit guest await.
export const asyncIteration = String.raw`
    const getIteratorPrototype = Object.getPrototypeOf, IteratorTypeError = TypeError;
    const asyncGenerator = (async function* () {})();
    const asyncGeneratorPrototype = getIteratorPrototype(getIteratorPrototype(asyncGenerator));
    for (const name of ['next', 'return', 'throw']) {
      const method = asyncGeneratorPrototype[name];
      define(asyncGeneratorPrototype, name, {
        value: function (...args) { return watch(apply(method, this, args)); },
        writable: false, configurable: false,
      });
    }

    const asyncIteratorKey = Symbol.asyncIterator, iteratorKeyForLoop = Symbol.iterator;
    const isIteratorObject = value => value !== null && (typeof value === 'object' || typeof value === 'function');
    const iterationResult = value => {
      if (!isIteratorObject(value)) throw new IteratorTypeError('Iterator result must be an object');
      return value;
    };
    const completedIteration = Object.freeze({ __proto__: null, done: true });
    const forAwait = () => {
      let iterator, next, async, yielded = false, closing;
      const close = () => {
        if (!yielded || closing) return closing;
        yielded = false;
        closing = watch((async () => {
          const method = iterator.return;
          if (method === null || method === undefined) return;
          const value = apply(method, iterator, []);
          if (async) iterationResult(await adopt(value));
          else {
            const result = iterationResult(value);
            void result.done;
            await adopt(result.value);
          }
        })());
        return closing;
      };
      const step = () => watch((async () => {
        yielded = false;
        const value = apply(next, iterator, []);
        if (async) {
          const result = iterationResult(await adopt(value));
          // QuickJS can read the value even when done is true. Do not expose
          // the source getter or register a close once the iterator exhausted.
          if (result.done) return completedIteration;
          return {
            __proto__: null,
            done: false,
            get value() { const item = result.value; yielded = true; return item; },
          };
        }
        const result = iterationResult(value);
        const done = !!result.done;
        const unwrapped = result.value;
        let item;
        try { item = await adopt(unwrapped); }
        catch (error) {
          // Async-from-sync closes the underlying sync iterator on a yielded
          // promise rejection. The original rejection wins over close errors.
          if (!done) {
            try {
              const method = iterator.return;
              if (method !== null && method !== undefined) apply(method, iterator, []);
            } catch {}
          }
          throw error;
        }
        return { __proto__: null, done, get value() { yielded = !done; return item; } };
      })());
      return {
        iterable: source => ({
          [asyncIteratorKey]() {
            const method = source[asyncIteratorKey];
            async = method !== null && method !== undefined;
            iterator = apply(async ? method : source[iteratorKeyForLoop], source, []);
            if (!isIteratorObject(iterator)) throw new IteratorTypeError('Iterator must be an object');
            next = iterator.next;
            return {
              next: step,
              // The pinned engine can call return without awaiting its promise.
              // The enclosing guest finally awaits the recorded close exactly once.
              return() { close(); return completedIteration; },
            };
          },
        }),
        close,
      };
    };
    define(globalThis, '__cmForAwait', { value: forAwait });
`
