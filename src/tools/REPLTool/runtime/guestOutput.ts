// Executed once inside QuickJS. Only log/output and the selected completion
// enter model context. Console diagnostics stay in this interpreter generation.
export const guestOutput = String.raw`
    const sliceText = String.prototype.slice;
    const maxConsoleChars = 64 * 1024, maxConsoleLines = 256;
    const lines = create(null);
    let firstLine = 0, lastLine = 0, storedChars = 0, droppedLines = 0;
    const formatLine = (args, budget = 256 * 1024) => {
      let line = '';
      for (let i = 0; i < args.length; i++) {
        const value = args[i];
        let text;
        if (typeof value === 'object' && value !== null) {
          try { text = encodeCompletion(value, budget, true, false, 256 * 1024); }
          catch { text = '[value unavailable]'; }
        }
        line += (i ? ' ' : '') + (text ?? asString(value));
      }
      return line;
    };
    const logLine = (...args) => call('console', formatLine(args, selectionBudget));
    const consoleLine = (...args) => {
      const text = formatLine(args);
      const line = text.length > maxConsoleChars
        ? apply(sliceText, text, [0, maxConsoleChars - 1]) + '…' : text;
      while (firstLine < lastLine &&
        (storedChars + line.length > maxConsoleChars || lastLine - firstLine >= maxConsoleLines)) {
        storedChars -= lines[firstLine].length;
        delete lines[firstLine++];
        droppedLines++;
      }
      storedChars += line.length;
      lines[lastLine++] = line;
    };
    const tail = (n = 10) => {
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeErrorType('console.tail expects a nonnegative line count');
      let text = '';
      const start = Math.max(firstLine, lastLine - n);
      for (let i = start; i < lastLine; i++) text += (i === start ? '' : '\n') + lines[i];
      return text;
    };
    const debugConsole = Object.freeze({
      log: consoleLine, warn: consoleLine, debug: consoleLine, info: consoleLine, error: consoleLine,
      tail, buffer: () => tail(maxConsoleLines), dropped: () => droppedLines,
    });
    const preview = (value, n = 200) => {
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeErrorType('preview expects a nonnegative character count');
      const saved = value?.savedOutput;
      const path = saved?.path ?? value?.file;
      const bytes = saved?.bytes ?? value?.bytes;
      const prefix = typeof path === 'string' && typeof bytes === 'number' ? bytes + ' bytes in ' + path + '\n' : '';
      const text = asString(value?.output ?? value?.data?.stdout ?? value);
      return prefix + (text.length <= n ? text : apply(sliceText, text, [0, n]) + '…');
    };
    shortcut('log', () => logLine);
    shortcut('preview', () => preview);
    shortcut('self', () => notebook);
    shortcut('console', () => debugConsole);
`
