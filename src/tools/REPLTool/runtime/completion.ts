// Runs in the guest bootstrap before user code can replace intrinsics. The
// worker drains host requests and guest jobs before reading native promise state.
export const completionHelpers = String.raw`
    const unsafeOutputHint = '. Inspect saved values locally and return a summary without that key.';
    const CompletionWeakSet = WeakSet, completionHas = WeakSet.prototype.has;
    const completionAdd = WeakSet.prototype.add, completionDelete = WeakSet.prototype.delete;
    const completionProxies = new CompletionWeakSet(), completionOmissions = new CompletionWeakSet();
    const isCompletionProxy = value => apply(completionHas, completionProxies, [value]);
    const isCompletionOmission = error => apply(completionHas, completionOmissions, [error]);
    const omitCompletion = message => {
      const error = new ErrorType(message);
      apply(completionAdd, completionOmissions, [error]);
      throw error;
    };

    // QuickJS does not expose a proxy test. Record both native creation paths
    // before hiding their originals so inspecting a result never runs a trap.
    const NativeProxy = Proxy, nativeRevocable = Proxy.revocable, CompletionTypeError = TypeError;
    const CompletionProxy = (function Proxy(target, handler) {
      if (!new.target) throw new CompletionTypeError('Proxy requires new');
      const proxy = new NativeProxy(target, handler);
      apply(completionAdd, completionProxies, [proxy]);
      return proxy;
    }).bind(undefined);
    define(CompletionProxy, 'name', { value: 'Proxy', configurable: true });
    define(CompletionProxy, 'revocable', { configurable: true, writable: true, value: (target, handler) => {
      const pair = nativeRevocable(target, handler);
      apply(completionAdd, completionProxies, [pair.proxy]);
      return pair;
    } });
    define(globalThis, 'Proxy', { value: CompletionProxy, writable: true, configurable: true });

    const completionHasOwn = Object.hasOwn, completionSetPrototype = Object.setPrototypeOf, completionNumber = Number;
    const completionErrorPrototype = ErrorType.prototype;
    const completionDatePrototype = Date.prototype, completionTime = Date.prototype.getTime;
    const completionISO = Date.prototype.toISOString;
    const completionMapPrototype = Map.prototype, completionMapEach = Map.prototype.forEach;
    const completionSetPrototypeObject = Set.prototype, completionSetEach = Set.prototype.forEach;
    const completionMapSize = descriptor(completionMapPrototype, 'size').get;
    const completionSetSize = descriptor(completionSetPrototypeObject, 'size').get;
    const completionDescriptor = (value, enumerable = true) => {
      const d = create(null);
      d.value = value;
      d.enumerable = enumerable;
      d.writable = true;
      d.configurable = true;
      return d;
    };
    const completionArray = () => completionSetPrototype([], null);
    // Only the display snapshot changes; the notebook and request inputs keep their own types.
    const displayPrimitive = value => {
      const type = typeof value;
      if (type === 'bigint') return asString(value) + 'n';
      if (type === 'symbol' || (type === 'number' && !finite(value))) return asString(value);
      return value;
    };
    const completionIsError = proto => {
      for (let depth = 0; proto && proto !== plainPrototype && depth <= 64; depth++) {
        if (proto === completionErrorPrototype) return true;
        if (isCompletionProxy(proto)) return false;
        proto = getPrototype(proto);
      }
      return false;
    };
    const completionErrorField = (value, field, fallback) => {
      for (let current = value; current !== plainPrototype; current = getPrototype(current)) {
        const d = descriptor(current, field);
        if (d) return completionHasOwn(d, 'value') && typeof d.value === 'string' ? d.value : fallback;
        if (current === completionErrorPrototype) break;
      }
      return fallback;
    };
    const encodeCompletion = (result, budget, emit = true, probing = false, inspectionBudget = budget) => {
      const ancestors = new CompletionWeakSet();
      const limit = budget;
      const inspectionLimit = inspectionBudget;
      let omitted;
      const spend = (size, inspect = true) => {
        if (inspect) inspectionBudget -= size;
        budget -= size;
        if (budget >= 0 && inspectionBudget >= 0) return;
        if (!emit) omitCompletion('Result inspection limit');
        if (inspectionBudget < 0 && inspectionLimit < limit) throw new ErrorType('Final result exceeds the inspection limit. Select a smaller result.');
        throw new ErrorType('Final result exceeds the ' + limit + '-byte implicit output limit. Select a smaller result.');
      };
      const unsupported = reason => { omitted ??= reason; };
      const visit = (value, depth) => {
        spend(1);
        if (depth > 64) omitCompletion('Result exceeds the JSON nesting limit');
        if (isCompletionProxy(value)) return unsupported('Proxy values cannot be displayed');
        // Explicit output suppresses encoding, but a selected rejection must
        // still be reported. Walk containers without allocating a second copy.
        if (!emit && (value === null || typeof value !== 'object')) return undefined;
        value = displayPrimitive(value);
        if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
        if (typeof value === 'string') { spend(value.length, false); return value; }
        if (typeof value !== 'object') return undefined;
        if (apply(completionHas, ancestors, [value])) return unsupported('Cyclic result cannot be displayed');
        apply(completionAdd, ancestors, [value]);
        try {
          const state = promiseState(value);
          if (state !== undefined) {
            if (state[0] === 2) throw state[1];
            if (state[0] === 0 && probing) return undefined;
            if (state[0] === 0) throw new ErrorType('Selected promise did not settle');
            return visit(state[1], depth);
          }
          const proto = getPrototype(value);
          if (proto === completionDatePrototype) {
            if (!emit) return undefined;
            let time;
            try { time = apply(completionTime, value, []); }
            catch { return unsupported('Non-plain data in result'); }
            return finite(time) ? visit(apply(completionISO, value, []), depth) : null;
          }
          if (proto === completionMapPrototype || proto === completionSetPrototypeObject) {
            const out = emit ? completionArray() : undefined;
            const map = proto === completionMapPrototype;
            const each = map ? completionMapEach : completionSetEach;
            let index = 0;
            // Verify the receiver before walking so errors from visiting entries
            // are never mistaken for an invalid Map or Set receiver.
            try { apply(map ? completionMapSize : completionSetSize, value, []); }
            catch { return unsupported('Non-plain data in result'); }
            apply(each, value, [(item, key) => {
              const snapshot = map ? visit([key, item], depth + 1) : visit(item, depth + 1);
              if (out) define(out, index++, completionDescriptor(snapshot ?? null));
            }]);
            return out;
          }
          const array = isArray(value);
          const error = !array && completionIsError(proto);
          if (!array && !error && proto !== plainPrototype && proto !== null) return unsupported('Non-plain data in result');
          const out = emit ? (array ? completionArray() : create(null)) : undefined;
          if (out && error) {
            const name = completionErrorField(value, 'name', 'Error');
            const message = completionErrorField(value, 'message', '');
            spend('name'.length + 'message'.length);
            spend(name.length + message.length, false);
            define(out, 'name', completionDescriptor(name));
            define(out, 'message', completionDescriptor(message));
          }
          const length = array ? descriptor(value, 'length').value : 0;
          if (array && out) { spend(length); out.length = length; }
          const own = keys(value);
          for (let i = 0; i < own.length; i++) {
            const key = own[i];
            if (typeof key !== 'string') continue;
            if (array) {
              const index = completionNumber(key);
              if (!(index >= 0 && index < length && index % 1 === 0 && asString(index) === key)) continue;
            }
            if (error && (key === 'name' || key === 'message' || key === 'stack')) continue;
            const d = descriptor(value, key);
            if (!array && !d.enumerable) continue;
            if (!completionHasOwn(d, 'value')) { unsupported('Accessor properties cannot be displayed'); continue; }
            if (key === 'output' && derivedShellText(value, d.value)) continue;
            const item = visit(d.value, depth + 1);
            if (!out || item === undefined) continue;
            if (!array) {
              if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
                unsupported('Unsafe JSON key in result: ' + key + unsafeOutputHint);
                continue;
              }
              spend(key.length);
            }
            define(out, key, completionDescriptor(item));
          }
          return out;
        } finally {
          apply(completionDelete, ancestors, [value]);
        }
      };
      const snapshot = visit(result, 0);
      if (!emit) return undefined;
      if (omitted) omitCompletion(omitted);
      if (typeof result === 'function') {
        omitCompletion('Value serialized to undefined.');
      }
      return stringify(snapshot);
    };
`
