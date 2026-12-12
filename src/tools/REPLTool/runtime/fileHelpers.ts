export const fileHelpers = String.raw`
    const parseFileJson = JSON.parse, isFileEditArray = Array.isArray;
    const splitFileText = String.prototype.split;
    const fileCharCodeAt = String.prototype.charCodeAt, sliceFileText = String.prototype.slice;
    const readFile = path => ({
      name: path,
      text: () => call('file', { path }),
      json: () => watch((async () => {
        const text = await call('file', { path });
        return parseFileJson(apply(fileCharCodeAt, text, [0]) === 0xfeff
          ? apply(sliceFileText, text, [1]) : text);
      })()),
      lines: () => watch((async () => apply(splitFileText, await call('file', { path }), [/\r?\n/]))()),
      exists: () => call('file', { path, op: 'exists' }),
      slice: (offset, limit) => call('file', {
        path, op: 'slice', ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }),
      }),
    });
    const editFile = (path, oldString, newString, opts) => {
      const batch = isFileEditArray(oldString);
      const input = batch ? { path, edits: oldString } : { path, oldString, newString };
      const options = batch ? newString : opts;
      return call('edit', options === undefined ? input : { ...input, options });
    };
    const writeFile = (path, content) => call('write', { path, content });
`
