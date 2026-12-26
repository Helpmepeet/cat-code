export const namedToolHelpers = String.raw`
    const parseNamed = JSON.parse, execNamed = RegExp.prototype.exec;
    const namedField = (object, field) => object && descriptor(object, field)?.value;
    const denyBare = create(null), denyMember = create(null);
    for (const name of ['__proto__', 'constructor', 'prototype', 'then', 'call', 'discover', 'list']) denyMember[name] = true;
    for (const name of [
      'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
      'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
      'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in',
      'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
      'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
      'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
      'tools', 'sh', '$', 'file', 'edit', 'write', 'searchTools', 'describeTool',
      'console', 'output',
    ]) denyBare[name] = true;
    const namedErrorMessage = (error, fallback) => {
      const message = !isCompletionProxy(error) && namedField(error, 'message');
      return typeof message === 'string' && message ? message : fallback;
    };
    const namedText = content => {
      if (typeof content === 'string') return content;
      if (!isArray(content)) return '';
      let text = '';
      for (let i = 0; i < content.length; i++) {
        const block = content[i];
        const value = namedField(block, 'text');
        if (namedField(block, 'type') === 'text' && typeof value === 'string') text += (text ? '\n' : '') + value;
      }
      return text;
    };
    const namedResult = (name, mcp, input, staleMcp) => {
      if (staleMcp) return watch(NativePromise.reject(new ErrorType('The grant or server for this shortcut changed. Check tools.list() and get the current tool.')));
      return mapRequest(() => call('tool', { name, input, nothrow: true }), result =>
        projectNamedResult(name, mcp, result), error => {
          const message = namedErrorMessage(error, 'Tool request failed.');
          if (mcp) throw new ErrorType(message);
          return { error: message };
        });
    };
    const projectNamedResult = (name, mcp, result) => {
      if (namedField(result, 'isError')) {
        const message = namedText(namedField(result, 'content')) || name + ' failed.';
        if (!mcp) return { error: message };
        const error = new ErrorType(message);
        if (namedField(result, 'contentComplete') === true) {
          try { define(error, 'detail', { value: parseNamed(message), enumerable: true }); } catch {}
        }
        throw error;
      }
      if (!mcp) {
        const data = namedField(result, 'data');
        if (namedField(result, 'dataComplete') === true) return data;
        // A mutation or command can succeed without returning the entire payload.
        if ((name === 'Write' || name === 'Edit') && namedField(result, 'dataComplete') === false &&
            namedField(data, 'outputIncomplete') === true) return data;
        if ((name === 'Bash' || name === 'TaskOutput') && namedField(data, 'outputIncomplete') === true) return data;
        const media = namedField(result, 'media');
        if (media) return media;
        return { error: namedField(result, 'dataUnavailable') || 'Complete structured tool data is unavailable. Use tools.call for the tool receipt.' };
      }
      if (namedField(result, 'structuredContentComplete') === true) return namedField(result, 'structuredContent');
      if (namedField(result, 'contentComplete') !== true) throw new ErrorType('Complete MCP tool output is unavailable. Use tools.call for the tool receipt.');
      const text = namedText(namedField(result, 'content'));
      try { return parseNamed(text); } catch { return text; }
    };
    const namedDiscovery = input => mapRequest(() => call('discover', input), value => value,
      error => ({ error: namedErrorMessage(error, 'Tool discovery failed.') }));
    const searchTools = (query, max) => namedDiscovery({
      op: 'namedSearch', query, ...(max === undefined ? {} : { max }),
    });
    const describeTool = name => namedDiscovery({ op: 'namedDescribe', name });
    const bareNamedBindings = create(null);
    let activeNamedTools, activeNamedTable, activeNamedList, activeNamedMcp;
    const installBareTool = name => {
      if (denyMember[name] || denyBare[name] || apply(execNamed, /^__cm/, [name]) ||
          !apply(execNamed, /^[A-Za-z_$][\w$]*$/, [name]) || descriptor(notebook, name)) return;
      const get = () => activeNamedTable[name];
      shortcut(name, get);
      bareNamedBindings[name] = get;
    };
    const mergeNamedTools = ({ add: entries, remove }) => {
      const table = activeNamedTable;
      for (let i = 0; i < remove.length; i++) {
        const name = remove[i];
        delete activeNamedList[name];
        delete activeNamedMcp[name];
        if (!denyMember[name]) delete table[name];
      }
      for (let i = 0; i < entries.length; i++) {
        const { name, mcp } = entries[i];
        if (activeNamedList[name]) continue;
        const binding = mcp && namedField(entries[i], 'binding');
        activeNamedList[name] = true;
        if (denyMember[name]) continue;
        activeNamedMcp[name] = mcp && (binding || true);
        table[name] = (input = {}) => namedResult(name, mcp, input, mcp
          ? binding ? activeNamedMcp[name] !== binding : table !== activeNamedTable || !activeNamedMcp[name]
          : table !== activeNamedTable && activeNamedMcp[name]);
        installBareTool(name);
      }
      const installedNames = keys(bareNamedBindings);
      for (let i = 0; i < installedNames.length; i++) {
        const name = installedNames[i];
        if (descriptor(notebook, name)?.get !== bareNamedBindings[name]) {
          delete bareNamedBindings[name];
        } else if (!descriptor(table, name)) {
          delete notebook[name];
          delete bareNamedBindings[name];
        }
      }
    };
    const setNamedTools = entries => {
      const table = create(null);
      table.call = value => call('tool', value);
      table.discover = value => call('discover', value);
      table.list = () => keys(activeNamedList);
      // The active cell can receive later declarations. Guest code only sees
      // a read-only view, and an earlier cell's view keeps its own closures.
      const immutable = () => false;
      const traps = create(null);
      traps.set = traps.deleteProperty = traps.defineProperty = traps.setPrototypeOf = traps.preventExtensions = immutable;
      activeNamedTools = new CompletionProxy(table, traps);
      activeNamedTable = table;
      activeNamedList = create(null);
      activeNamedMcp = create(null);
      mergeNamedTools({ add: entries, remove: [] });
      return activeNamedTools;
    };
`
