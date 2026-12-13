// Only the caller can mark a real host response or internal sleep promise
// external. Guest-provided executors and thenables remain exclusive.
export const waitOwners = String.raw`
    const waitInfo = new WeakMap(), markWait = WeakMap.prototype.set, getWait = WeakMap.prototype.get;
    const waitPrototype = NativePromise.prototype, promiseSpecies = Symbol.species;
    const waitFunctionPrototype = Function.prototype;
    const OwnerMap = WeakMap, mapGet = (map, key) => apply(getWait, map, [key]);
    const newWaitOwner = () => ({ __proto__: null, parents: new OwnerMap() });
    let waitOwner = newWaitOwner();
    const childOf = (promise, parent) => {
      if (promise !== parent) {
        apply(markWait, waitInfo, [promise, waitOwner]);
        if (parent !== undefined) apply(markWait, waitOwner.parents, [promise, parent]);
      }
      return promise;
    };
    const externalWait = promise => childOf(promise, undefined);
    // Keep built-in transformations linked to the real request they await.
    // Only this closure sees the direct response promise, never guest callbacks.
    const mapRequest = (invoke, project, onFailure) => {
      let request;
      const result = watch((async () => {
        let response;
        try { request = invoke(); response = await request; }
        catch (error) { if (onFailure) return onFailure(error); throw error; }
        return project(response);
      })());
      return request ? childOf(result, request) : result;
    };
    const forgetWait = WeakMap.prototype.delete;
    // A delivered object could itself be a guest thenable. Revoke the
    // external dependency before assimilation can consult any guest code.
    const delivering = promise => apply(forgetWait, waitInfo, [promise]);
    const pristinePromise = value => {
      if (!value || typeof value !== 'object' || isCompletionProxy(value)) return false;
      return getPrototype(value) === waitPrototype &&
        !descriptor(value, 'constructor') && !descriptor(value, 'then') &&
        getPrototype(TrackedPromise) === waitFunctionPrototype &&
        !descriptor(TrackedPromise, promiseSpecies) &&
        !descriptor(waitFunctionPrototype, promiseSpecies) &&
        !descriptor(plainPrototype, promiseSpecies) &&
        getPrototype(waitFunctionPrototype) === plainPrototype && getPrototype(plainPrototype) === null;
    };
    const checkWaitOwner = value => {
      const info = apply(getWait, waitInfo, [value]);
      if (info && info !== waitOwner && promiseState(value)?.[0] === 0) {
        if (info.cancelled) throw new ErrorType('This promise belongs to a cancelled Script. Start a fresh operation.');
        throw new ErrorType('This promise belongs to a running Script. Wait for its result before using it.');
      }
    };
    const isManagedWait = promise => {
      let budget = 512;
      const follows = (promise, depth) => {
        while (--budget >= 0 && ++depth <= 64) {
          if (mapGet(waitInfo, promise) !== waitOwner || promiseState(promise)?.[0] !== 0) return false;
          const parent = mapGet(waitOwner.parents, promise);
          if (parent === undefined) return true;
          if (isArray(parent)) {
            let waiting = false;
            for (let i = 0; i < parent.length; i++) {
              if (promiseState(parent[i])?.[0] !== 0) continue;
              if (!follows(parent[i], depth)) return false;
              waiting = true;
            }
            return waiting;
          }
          promise = parent;
        }
        return false;
      };
      return follows(promise, 0);
    };
    const waitData = (object, key) => {
      const field = descriptor(object, key);
      return field && completionHasOwn(field, 'value') ? field.value : undefined;
    };
    const joinParents = values => {
      if (isCompletionProxy(values) || !isArray(values) || values.length > 256 ||
          getPrototype(values) !== arrayProto || descriptor(values, iteratorKey) ||
          waitData(arrayProto, iteratorKey) !== arrayIterator ||
          waitData(arrayIteratorProto, 'next') !== arrayIteratorNext) return;
      const parents = [];
      for (let i = 0; i < values.length; i++) {
        const parent = waitData(values, i);
        if (!pristinePromise(parent)) return;
        checkWaitOwner(parent);
        define(parents, i, { __proto__: null, value: parent });
      }
      return parents;
    };
    const combinePromises = (fn, args) => {
      // A custom iterable can run arbitrary code or yield unrelated promises.
      const parents = joinParents(args[0]);
      const result = apply(fn, NativePromise, args);
      return watch(parents ? childOf(result, parents) : result);
    };
    const nativeResolve = NativePromise.resolve;
    const adopt = value => {
      checkWaitOwner(value);
      const native = pristinePromise(value);
      const result = apply(nativeResolve, NativePromise, [value]);
      return watch(native ? childOf(result, value) : result);
    };
    // Promise combinators also use the constructor's resolve function.
    define(NativePromise, 'resolve', { value: adopt });
    define(globalThis, '__cmAdopt', { value: adopt });
    // QuickJS does not expose the outer promise of an async invocation from
    // inside the function. Another cell could await it, pinning the very cell
    // needed to settle it. Drain this native boundary before switching cells.
    // Other calls in the same cell can still run concurrently.
    define(globalThis, '__cmAsyncAwait', { value: value => {
      checkWaitOwner(value);
      return watch(apply(nativeResolve, NativePromise, [value]));
    } });
    define(waitPrototype, 'then', { value: function(...args) {
      checkWaitOwner(this);
      const trusted = pristinePromise(this);
      const result = apply(nativeThen, this, args);
      return watch(trusted ? childOf(result, this) : result);
    }, writable: false, configurable: false });
`
