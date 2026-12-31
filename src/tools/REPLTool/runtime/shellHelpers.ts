// Runs inside the isolate. Capture values and source location at the tag.
// Defer dispatch for one microtask to collect synchronous shell options.
// A direct bridge invocation submits older pending tags first.
export const shellHelpers = String.raw`
    const shellParse = JSON.parse, shellSplit = String.prototype.split;
    const shellReplace = String.prototype.replaceAll, shellEndsWith = String.prototype.endsWith,
      shellSlice = String.prototype.slice;
    const shellResults = new WeakMap();
    const shellMethod = (value, key, d) => !d.enumerable &&
      (key === 'text' || key === 'lines' || key === 'json' || key === 'toString' || key === 'readRange') &&
      apply(lookup, shellResults, [value]) !== undefined;
    // A dollar result's printable output repeats the structured fields. Fold
    // it only for automatic display while those exact fields are still shown.
    const shellTextFields = ['stdout', 'stderr', 'error', 'exitCode'];
    const derivedShellText = (value, text) => {
      const original = apply(lookup, shellResults, [value]);
      if (!original || text !== original.output) return false;
      for (let i = 0; i < shellTextFields.length; i++) {
        const key = shellTextFields[i];
        const d = descriptor(value, key);
        if (d ? !d.enumerable || !completionHasOwn(d, 'value') || d.value !== original[key]
              : original[key] !== undefined) return false;
      }
      return true;
    };
    let pendingShell;
    const enqueueShell = start => {
      const entry = { __proto__: null, start, next: undefined };
      if (pendingShell) {
        pendingShell.tail.next = entry;
        pendingShell.tail = entry;
      } else pendingShell = { __proto__: null, head: entry, tail: entry };
      return entry;
    };
    // Each eager job submits through its own tag. Explicit calls submit the whole queue.
    const flushShell = through => {
      while (pendingShell) {
        const entry = pendingShell.head;
        if (entry.next) pendingShell.head = entry.next;
        else pendingShell = undefined;
        entry.next = undefined;
        entry.start();
        if (entry === through) break;
      }
    };
    const checkShellOptions = started => {
      if (started) throw new TypeErrorType('Shell options are fixed. Set them before awaiting or calling another tool.');
    };
    const shellEscape = value => {
      if (typeof value !== 'string') throw new TypeErrorType('$.escape expects a string.');
      return "'" + apply(shellReplace, value, ["'", "'\\''"]) + "'";
    };
    const renderShell = out => {
      let text = out.stdout;
      if (out.stderr) text += (text ? '\n' : '') + '[stderr] ' + out.stderr;
      if (out.error && out.error !== out.stderr) text += (text ? '\n' : '') + '[error] ' + out.error;
      if (out.exitCode) text += (text ? '\n' : '') + '[exit ' + out.exitCode + ']';
      return text;
    };
    class ShellError extends ErrorType {
      constructor(out, message) {
        super(message || out.error || (out.running ? 'Bash is still running with task ID ' + out.running.taskId + '.'
          : out.output || renderShell(out) || 'Shell command failed.'));
        this.name = 'ShellError';
        this.stdout = out.stdout;
        this.stderr = out.stderr;
        this.exitCode = out.exitCode;
        this.truncated = out.truncated;
        if (out.file) this.file = out.file;
        if (out.running) this.running = out.running;
        if (out.unsandboxedRetry) this.unsandboxedRetry = out.unsandboxedRetry;
      }
    }
    const readShell = (text, type) => type === 'lines' ? apply(shellSplit, text, [/\r?\n/])
      : type === 'json' ? shellParse(text) : text;
    const shellErrorText = error => typeof error?.message === 'string' ? error.message : 'Shell request failed.';
    // Copy only authored data. Inherited toJSON, option names and shell
    // fields must not alter a future command or its success classification.
    const shellSnapshot = value => validate(value, false, [], 0, 'value', true);
    const shellData = (object, key) => {
      if (!object || isCompletionProxy(object)) throw new TypeErrorType('Expected shell template data.');
      const d = descriptor(object, key);
      if (!d || !completionHasOwn(d, 'value')) throw new TypeErrorType('Expected an own data property.');
      return d.value;
    };
    const shellArraySnapshot = (array, snapshot) => {
      if (isCompletionProxy(array) || !isArray(array)) throw new TypeErrorType('Expected a shell argument array.');
      const length = shellData(array, 'length');
      if (keys(array).length !== length + 1) throw new TypeErrorType('Expected a dense shell argument array.');
      const out = completionArray();
      for (let i = 0; i < length; i++) define(out, i, completionDescriptor(snapshot(shellData(array, i))));
      return out;
    };
    const dollarOperand = (value, allowContainer = true) => {
      if (value === null || value === undefined) throw new TypeErrorType('null and undefined are not shell arguments.');
      if (typeof value !== 'object') return shellSnapshot(value);
      const original = apply(lookup, shellResults, [value]);
      if (original) {
        if (!original.canInterpolate) {
          throw new TypeErrorType('Complete stdout is unavailable for this $ result. Wait for a running command or read the saved output explicitly.');
        }
        const text = original.stdout;
        return apply(shellEndsWith, text, ['\n']) ? apply(shellSlice, text, [0, -1]) : text;
      }
      if (allowContainer && !isCompletionProxy(value)) {
        if (isArray(value)) return shellArraySnapshot(value, item => dollarOperand(item, false));
        const proto = getPrototype(value), names = keys(value);
        if ((proto === plainPrototype || proto === null) && names.length === 1 && names[0] === 'raw') {
          const raw = shellData(value, 'raw');
          if (typeof raw === 'string') return { __proto__: null, raw };
        }
      }
      throw new TypeErrorType('Use a shell argument, an array of arguments, or {raw: shellText}.');
    };
    const dollarTemplate = (strings, values) => ({ __proto__: null, dollar: true,
      literals: shellArraySnapshot(shellData(strings, 'raw'), part => {
        if (typeof part !== 'string') throw new TypeErrorType('Expected shell template text.');
        return part;
      }),
      values: shellArraySnapshot(values, dollarOperand),
    });
    const shell = (dollar, strings, values) => {
      const stack = new ErrorType().stack;
      let request, problem, started = false, reader = false, throwing = dollar, allowFailureText = false;
      let response, exact, delivered, unavailable, whole, savedReader, reading;
      try {
        if (dollar && typeof strings === 'string') {
          if (values.length > 1) throw new TypeErrorType('Use $(command, timeoutMs?) for a plain command string.');
          request = { __proto__: null, dollar, command: strings };
          if (values.length && values[0] !== undefined) request.timeout = shellSnapshot(values[0]);
        } else if (dollar) {
          request = dollarTemplate(strings, values);
        } else {
          request = shellSnapshot({ literals: strings?.raw, values });
        }
      } catch (error) {
        invalidInput();
        problem = dollar ? shellErrorText(error)
          : 'Use sh as a tagged template with strings, finite numbers, or nonempty arrays of those values.';
      }
      const entry = enqueueShell(() => {
        started = true;
        if (problem) return;
        if (reader && dollar) request.readFull = true;
        try { response = call('shell', request, stack, true); childOf(result, response); }
        catch (error) { problem = shellErrorText(error); }
      });
      // The promise owns its methods. Drop their back-reference when it
      // settles so QuickJS can release unused jobs without a cycle collection.
      let failed;
      let result = watch((async () => {
        try {
          await 0;
          if (!started) flushShell(entry);
          let receipt;
          if (!problem) {
            try { receipt = await response; }
            catch (error) { problem = shellErrorText(error); }
          }
          if (problem) {
            receipt = dollar ? { error: problem, exitCode: null, stdout: '', stderr: problem, truncated: false, whole: false }
              : { isError: true, content: problem };
          }
          if (problem && !dollar && !throwing) {
            unavailable = problem;
            whole = false;
            delivered = { stdout: '', stderr: problem, exitCode: null, error: problem };
            return receipt;
          }
          receipt = { __proto__: null, ...receipt };
          const stdout = receipt.stdout ?? (receipt.data && descriptor(receipt.data, 'stdout')?.value) ?? '';
          const stderr = receipt.stderr ?? (receipt.data && descriptor(receipt.data, 'stderr')?.value) ?? '';
          const exitCode = receipt.exitCode === undefined ? (receipt.isError ? null : 0) : receipt.exitCode;
          const failed = dollar ? !!receipt.error || (!!exitCode && !receipt.note) : receipt.isError;
          whole = receipt.whole ?? (!failed && receipt.dataComplete === true);
          const out = dollar ? receipt : { __proto__: null, ...receipt, stdout, stderr, exitCode, whole, truncated: receipt.truncated ?? !whole };
          if (dollar) {
            exact = receipt.fullText ?? stdout;
            delete out.fullText;
            const token = receipt.spillToken;
            delete out.spillToken;
            if (typeof token === 'string') define(out, 'readRange', { value: (offset = 0, maxBytes) =>
              call('shell', { __proto__: null, op: 'readRange', token, offset, ...(maxBytes === undefined ? {} : { maxBytes }) }) });
            // Keep the verified reader after a busy transfer slot or low guest
            // headroom. A later explicit read can retry without rerunning Bash.
            const size = receipt.savedBytes;
            if (typeof token === 'string' && !whole && receipt.spillComplete &&
                size >= 4 && size <= helperTextBytes) {
              savedReader = () => call('shell', { __proto__: null, op: 'readRange', token, full: true, maxBytes: size });
            }
            // The promise's eager reader may have retrieved the entire file.
            // The synchronous readers on the resolved object see its preview.
            out.whole = whole && !out.truncated;
            unavailable = receipt.error;
          } else if (!failed && whole && receipt.data && typeof descriptor(receipt.data, 'stdout')?.value === 'string') {
            exact = receipt.data.stdout;
          } else if (failed && allowFailureText && exitCode !== null && !receipt.running && !receipt.withheld) {
            exact = stdout;
          } else {
            unavailable = receipt.textUnavailable ||
              (typeof receipt.content === 'string' && apply(trim, receipt.content, []) ? receipt.content : 'Complete shell output is unavailable.');
          }
          out.output = renderShell(out);
          delivered = { __proto__: null, stdout, stderr, exitCode, truncated: out.truncated, output: out.output,
            file: out.file, running: out.running, error: out.error, unsandboxedRetry: out.unsandboxedRetry };
          if (throwing && failed && !out.running) throw new ShellError(delivered, unavailable);
          // Only the complete inline stdout belongs to this resolved object.
          // Promise readers and range reads have their own completeness checks.
          delivered.canInterpolate = out.whole === true && !delivered.running && !unavailable && exitCode !== null;
          apply(put, shellResults, [out, dollar ? delivered : null]);
          define(out, 'toString', { value: () => delivered.output });
          for (const type of ['text', 'json', 'lines']) define(out, type, { value: () => {
            if (delivered.running || unavailable) throw new ShellError(delivered, unavailable);
            return readShell(stdout, type);
          }});
          return out;
        } catch (error) {
          failed = { __proto__: null, error };
          throw error;
        } finally {
          response = result = undefined;
        }
      })());
      define(result, 'whole', { get: () => whole });
      for (const type of ['text', 'json', 'lines']) define(result, type, { value: () => {
        reader = true;
        // Preserve the managed wait for early readers and the original
        // rejection for readers attached after the job has settled.
        const pending = result;
        const operation = (async () => {
          await pending;
          if (failed) throw failed.error;
          if (delivered.running || unavailable) throw new ShellError(delivered, unavailable);
          // An eager read already attempted this transfer. Do not retry until
          // the caller asks again after the command has settled.
          if (savedReader && !whole && !(pending && request.readFull)) {
            const attempt = reading ??= savedReader();
            const full = await attempt;
            if (full) { exact = full.text; whole = true; reading = savedReader = undefined; }
            else if (reading === attempt) reading = undefined;
          }
          return readShell(exact, type);
        })();
        return watch(pending ? childOf(operation, pending) : operation);
      }});
      const option = (key, value) => {
        checkShellOptions(started);
        if (!problem) {
          try {
            const snapshot = shellSnapshot(value);
            request[key] = key === 'env' && request[key] && snapshot && !isArray(snapshot) && typeof snapshot === 'object'
              ? { __proto__: null, ...request[key], ...snapshot } : snapshot;
          } catch {
            invalidInput();
            problem = 'Invalid .' + key + '() value. Use JSON data.';
          }
        }
        return result;
      };
      const setThrows = on => {
        checkShellOptions(started);
        if (typeof on !== 'boolean') {
          problem = '.throws() expects a boolean.';
          invalidInput();
        } else { throwing = on; allowFailureText = !on; }
        return result;
      };
      define(result, 'nothrow', { value: () => setThrows(false) });
      define(result, 'throws', { value: setThrows });
      // Bind quiet on access. A method that closes over the promise here
      // would recreate the cycle, even on jobs whose output was never read.
      define(result, 'quiet', { get() { return () => this; } });
      for (const key of ['timeout', 'env', 'cwd']) define(result, key, { value: value => option(key, value) });
      return result;
    };
    const shellTag = (strings, ...values) => shell(false, strings, values);
    const dollarTag = (strings, ...values) => shell(true, strings, values);
    for (const tag of [shellTag, dollarTag]) {
      define(tag, 'escape', { value: shellEscape });
      define(tag, 'ShellError', { value: ShellError });
    }
`
