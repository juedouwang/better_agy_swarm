const themeAliases = {
  '--bg': ['--color-background-primary', '--background'],
  '--surface': ['--color-background-secondary', '--background-secondary'],
  '--surface-2': ['--color-background-tertiary', '--background-tertiary'],
  '--border': ['--color-border-primary', '--border-color'],
  '--text': ['--color-text-primary', '--foreground'],
  '--text-muted': ['--color-text-secondary', '--foreground-muted'],
  '--accent': ['--color-text-info', '--color-border-info', '--focus-border'],
  '--ok': ['--color-text-success'],
  '--warn': ['--color-text-warning'],
  '--err': ['--color-text-danger'],
};

export function createMcpBridge({ onToolResult, onDisconnect }) {
  const root = document.documentElement;
  const standalone = window.parent === window;
  const pending = new Map();
  const queue = [];
  const appliedVariables = new Set();
  let nextId = 0;
  let inFlight = 0;
  let ready = false;
  let parentOrigin = '*';
  let hostTheme;
  let hostVariables = {};

  function applyHostContext(context = {}) {
    if (Object.hasOwn(context, 'theme')) hostTheme = context.theme;
    if (context.styles && Object.hasOwn(context.styles, 'variables')) {
      hostVariables = context.styles.variables || {};
    }
    if (hostTheme === 'light' || hostTheme === 'dark') root.dataset.theme = hostTheme;
    else delete root.dataset.theme;
    for (const name of appliedVariables) root.style.removeProperty(name);
    appliedVariables.clear();
    for (const [name, value] of Object.entries(hostVariables)) {
      // The host supplies CSS tokens. Reject URL syntax, escapes and declaration delimiters.
      if (!/^--[a-z][\w-]*$/i.test(name) || typeof value !== 'string' ||
          !/^[\w\s#.,%()+*/"' -]+$/u.test(value) || /\b(?:url|image-set|image|src)\s*\(/i.test(value)) continue;
      root.style.setProperty(name, value);
      appliedVariables.add(name);
    }
    for (const [name, aliases] of Object.entries(themeAliases)) {
      if (appliedVariables.has(name)) continue;
      const alias = aliases.find(token => appliedVariables.has(token));
      if (!alias) continue;
      root.style.setProperty(name, 'var(' + alias + ')');
      appliedVariables.add(name);
    }
  }

  function send(message) {
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, parentOrigin);
  }

  function request(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        send({ id, method, params });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  function toolPayload(result) {
    const message = result?.content?.find(item => item.type === 'text')?.text;
    if (result?.isError) throw new Error(message || 'The MCP tool returned an error.');
    if (result?.structuredContent !== undefined) return result.structuredContent;
    if (message !== undefined) {
      try { return JSON.parse(message); } catch { return message; }
    }
    return result;
  }

  window.addEventListener('message', event => {
    if (standalone || event.source !== window.parent ||
        (parentOrigin !== '*' && event.origin !== parentOrigin)) return;
    const message = event.data;
    if (message?.jsonrpc !== '2.0') return;
    if (message.method === 'ui/notifications/host-context-changed') {
      applyHostContext(message.params?.hostContext || message.params || {});
    } else if (message.method === 'ui/notifications/tool-result') {
      const result = message.params?.result || message.params;
      if (!result?.isError) onToolResult(toolPayload(result));
    } else if (message.method === 'ui/resource-teardown') {
      ready = false;
      const error = new Error('The host closed the Swarm Board.');
      for (const task of queue.splice(0)) task.reject(error);
      for (const task of pending.values()) task.reject(error);
      pending.clear();
      onDisconnect(error);
      if (Object.hasOwn(message, 'id')) send({ id: message.id, result: {} });
    } else if (!message.method && pending.has(message.id)) {
      const task = pending.get(message.id);
      pending.delete(message.id);
      if (parentOrigin === '*' && event.origin && event.origin !== 'null') parentOrigin = event.origin;
      if (message.error) task.reject(new Error(message.error.message || 'MCP request failed.'));
      else task.resolve(message.result);
    }
  });

  function drain() {
    while (ready && inFlight < 3 && queue.length) {
      const task = queue.shift();
      inFlight++;
      request('tools/call', { name: task.name, arguments: task.args })
        .then(toolPayload).then(task.resolve, task.reject)
        .finally(() => {
          inFlight--;
          drain();
        });
    }
  }

  return {
    standalone,
    async connect() {
      if (standalone) return false;
      let timeout;
      try {
        const result = await Promise.race([
          request('ui/initialize', {
            protocolVersion: '2025-06-18',
            appInfo: { name: 'better-agy-swarm-board', version: '0.1.0' },
            appCapabilities: {},
          }),
          new Promise((resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('The MCP host did not initialize the board.')), 8000);
          }),
        ]);
        applyHostContext(result?.hostContext);
        send({ method: 'ui/notifications/initialized' });
        ready = true;
        return true;
      } finally {
        clearTimeout(timeout);
        if (!ready) pending.clear();
      }
    },
    callTool(name, args) {
      if (!ready) return Promise.reject(new Error('The MCP host is unavailable.'));
      return new Promise((resolve, reject) => {
        queue.push({ name, args, resolve, reject });
        drain();
      });
    },
  };
}
