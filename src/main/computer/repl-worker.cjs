'use strict';

// Isolated child worker process for `computer_repl`.
// Zero external dependencies. Runs inside a stripped-env Node / Electron-as-Node
// child process forked by `repl.js`, executing guest scripts inside a hardened
// `node:vm` realm and brokering ONLY narrow serialized JSON-RPC messages over
// IPC. Parent terminates this worker with SIGKILL immediately on timeout,
// AbortSignal, or user takeover so post-await infinite loops can never block
// Electron's main process, HUD, or takeover handling.

function runComputerReplWorker(req) {
  const vm = req('node:vm');

  const sendMessage = (msg) => {
    try {
      if (typeof process.send === 'function' && process.connected) {
        process.send(msg);
      }
    } catch {
      // IPC closed; parent is terminating us.
    }
  };

  let activeCallId = null;
  let nextRpcId = 1;
  const pendingRpcs = new Map(); // rpcId -> { callId, settle }

  const rejectPendingForCall = (callId, message) => {
    for (const [rpcId, entry] of [...pendingRpcs.entries()]) {
      if (entry.callId !== callId) continue;
      pendingRpcs.delete(rpcId);
      try {
        entry.settle(false, message);
      } catch {
        // ignore
      }
    }
  };

  const sandbox = Object.create(null);
  sandbox.process = undefined;
  sandbox.require = undefined;
  sandbox.module = undefined;
  sandbox.exports = undefined;
  sandbox.global = undefined;
  sandbox.Buffer = undefined;

  const context = vm.createContext(sandbox, {
    name: 'computer_repl_worker',
    codeGeneration: { strings: false, wasm: false },
  });

  // Bootstrap all guest-visible objects strictly inside the VM realm so guest
  // code never receives a direct reference to host-realm functions, objects,
  // Promises, or Error constructors (blocking constructor-chain escapes).
  const bootstrapFn = new vm.Script(
    `(function (__host) {
      'use strict';
      const RECOGNIZED_FIND_KEYS = ['query', 'role', 'name', 'title', 'value', 'text', 'editable', 'enabled', 'focused', 'action', 'popup', 'source', 'offscreen', 'nth'];
      let cachedRefs = [];

      const isRegExpLike = (v) => {
        if (!v || typeof v !== 'object') return false;
        if (Object.prototype.toString.call(v) === '[object RegExp]') return true;
        return v.__regex === true && typeof v.source === 'string';
      };

      const coerceRegExp = (v) => {
        if (!isRegExpLike(v)) return null;
        if (Object.prototype.toString.call(v) === '[object RegExp]') return v;
        try {
          return new RegExp(String(v.source || ''), typeof v.flags === 'string' ? v.flags : '');
        } catch {
          return null;
        }
      };

      const matchesMatcher = (candidate, matcher) => {
        if (matcher === undefined || matcher === null) return true;
        const text = String(candidate == null ? '' : candidate);
        const re = coerceRegExp(matcher);
        if (re) {
          re.lastIndex = 0;
          return re.test(text);
        }
        if (typeof matcher === 'string') {
          const clauses = matcher.split('|').map((c) => c.trim()).filter(Boolean);
          if (clauses.length === 0) return true;
          const lower = text.toLowerCase();
          return clauses.some((clause) => lower.includes(clause.toLowerCase()));
        }
        return false;
      };

      const encodeForRpc = (value, seen) => {
        if (value === undefined || value === null) return value;
        const t = typeof value;
        if (t === 'string' || t === 'number' || t === 'boolean') return value;
        if (t === 'bigint') return value.toString();
        if (t !== 'object') return undefined;
        if (Object.prototype.toString.call(value) === '[object RegExp]') {
          return { __regex: true, source: value.source, flags: value.flags };
        }
        if (value instanceof Error) {
          return { error: String(value.message || value) };
        }
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        try {
          if (Array.isArray(value)) {
            return value.map((item) => encodeForRpc(item, seen));
          }
          const out = {};
          for (const key of Object.keys(value)) {
            const encoded = encodeForRpc(value[key], seen);
            if (encoded !== undefined) out[key] = encoded;
          }
          return out;
        } finally {
          seen.delete(value);
        }
      };

      const serializeResult = (value) => {
        if (value === undefined) return { hasValue: false, valueJson: '' };
        try {
          const encoded = encodeForRpc(value, new Set());
          return { hasValue: true, valueJson: JSON.stringify(encoded) };
        } catch {
          return { hasValue: true, valueJson: JSON.stringify(String(value)) };
        }
      };

      const sanitizeForFormat = (value, seen) => {
        if (value === undefined || value === null) return value;
        const t = typeof value;
        if (t === 'string' || t === 'number' || t === 'boolean') return value;
        if (t === 'bigint') return value.toString();
        if (t !== 'object') return undefined;
        if (Object.prototype.toString.call(value) === '[object RegExp]') return String(value);
        if (value instanceof Error) return value.message || String(value);
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        try {
          if (typeof value.toJSON === 'function') {
            try {
              return sanitizeForFormat(value.toJSON(), seen);
            } catch {
              // fall through
            }
          }
          if (Array.isArray(value)) {
            return value.map((item) => sanitizeForFormat(item, seen));
          }
          const out = {};
          for (const key of Object.keys(value)) {
            const sanitized = sanitizeForFormat(value[key], seen);
            if (sanitized !== undefined) out[key] = sanitized;
          }
          return out;
        } finally {
          seen.delete(value);
        }
      };

      const formatArg = (arg) => {
        if (typeof arg === 'string') return arg;
        if (arg === undefined) return 'undefined';
        if (arg === null) return 'null';
        if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') return String(arg);
        if (arg instanceof Error) return arg.message || String(arg);
        if (Object.prototype.toString.call(arg) === '[object RegExp]') return String(arg);
        try {
          return JSON.stringify(sanitizeForFormat(arg, new Set()), null, 2);
        } catch {
          return String(arg);
        }
      };

      const callRpc = (method, args) =>
        new Promise((resolve, reject) => {
          let payloadJson = '[]';
          try {
            payloadJson = JSON.stringify(encodeForRpc(args, new Set()));
          } catch (err) {
            reject(new Error('Could not serialize arguments for computer.' + method + ': ' + String(err && err.message ? err.message : err)));
            return;
          }
          __host.rpc(String(method), payloadJson, (ok, body, code) => {
            if (ok) {
              if (body === undefined || body === '') {
                resolve(undefined);
              } else {
                try {
                  resolve(JSON.parse(body));
                } catch (parseErr) {
                  reject(new Error('Invalid RPC payload: ' + String(parseErr && parseErr.message ? parseErr.message : parseErr)));
                }
              }
            } else {
              const e = new Error(String(body || 'computer.' + method + ' failed.'));
              if (code) e.code = String(code);
              reject(e);
            }
          });
        });

      const findInCachedRefs = (query) => {
        if (query === undefined || query === null) {
          return cachedRefs.map((item) => JSON.parse(JSON.stringify(item)));
        }
        if (typeof query === 'string' || isRegExpLike(query)) {
          return cachedRefs
            .filter(
              (item) =>
                matchesMatcher(item.label, query) ||
                matchesMatcher(item.titleText, query) ||
                matchesMatcher(item.description, query) ||
                matchesMatcher(item.value, query) ||
                matchesMatcher(item.role, query)
            )
            .map((item) => JSON.parse(JSON.stringify(item)));
        }
        if (typeof query !== 'object' || Array.isArray(query)) {
          throw new Error('find query must be a string, RegExp, or filter object.');
        }
        const hasRecognized = RECOGNIZED_FIND_KEYS.some((key) => query[key] !== undefined);
        if (!hasRecognized) {
          throw new Error(
            'find query object has no recognized filter fields. Supported fields: ' + RECOGNIZED_FIND_KEYS.join(', ') + '.'
          );
        }
        const matched = cachedRefs.filter((item) => {
          if (query.query !== undefined) {
            const ok =
              matchesMatcher(item.label, query.query) ||
              matchesMatcher(item.titleText, query.query) ||
              matchesMatcher(item.description, query.query) ||
              matchesMatcher(item.value, query.query) ||
              matchesMatcher(item.role, query.query);
            if (!ok) return false;
          }
          if (query.role !== undefined) {
            if (!matchesMatcher(item.role, query.role) && !matchesMatcher(item.rawRole, query.role)) {
              return false;
            }
          }
          if (query.name !== undefined) {
            const ok =
              matchesMatcher(item.label, query.name) ||
              matchesMatcher(item.titleText, query.name) ||
              matchesMatcher(item.description, query.name);
            if (!ok) return false;
          }
          if (query.title !== undefined) {
            const ok =
              matchesMatcher(item.label, query.title) ||
              matchesMatcher(item.titleText, query.title) ||
              matchesMatcher(item.description, query.title);
            if (!ok) return false;
          }
          if (query.value !== undefined && !matchesMatcher(item.value, query.value)) {
            return false;
          }
          if (query.text !== undefined) {
            const ok =
              matchesMatcher(item.label, query.text) ||
              matchesMatcher(item.titleText, query.text) ||
              matchesMatcher(item.description, query.text) ||
              matchesMatcher(item.value, query.text);
            if (!ok) return false;
          }
          if (typeof query.editable === 'boolean' && item.editable !== query.editable) return false;
          if (typeof query.enabled === 'boolean' && item.enabled !== query.enabled) return false;
          if (typeof query.focused === 'boolean' && item.focused !== query.focused) return false;
          if (typeof query.popup === 'boolean' && Boolean(item.popup) !== query.popup) return false;
          if (typeof query.offscreen === 'boolean' && Boolean(item.offscreen) !== query.offscreen) return false;
          if (query.source !== undefined && !matchesMatcher(item.source || 'ax', query.source)) return false;
          if (query.action !== undefined) {
            const actions = Array.isArray(item.actions) ? item.actions : [];
            if (!actions.some((action) => matchesMatcher(action, query.action))) return false;
          }
          return true;
        });
        const sliced =
          Number.isInteger(query.nth) && query.nth >= 0
            ? (matched[query.nth] ? [matched[query.nth]] : [])
            : matched;
        return sliced.map((item) => JSON.parse(JSON.stringify(item)));
      };

      const assertVmActive = () => {
        if (!__host.isActive()) {
          throw new Error('computer SDK can only be called during an active computer_repl invocation.');
        }
      };

      const logWith = (level, args) => {
        const parts = [];
        for (let i = 0; i < args.length; i += 1) parts.push(formatArg(args[i]));
        try {
          __host.log(level, parts.join(' '));
        } catch {
          // ignore
        }
      };

      const guestConsole = Object.freeze({
        log(...args) { logWith('log', args); },
        info(...args) { logWith('info', args); },
        warn(...args) { logWith('warn', args); },
        error(...args) { logWith('error', args); },
        debug(...args) { logWith('debug', args); },
      });

      const clipboardApi = Object.freeze({
        get() { return callRpc('clipboard.get', []); },
        set(text) { return callRpc('clipboard.set', [text]); },
      });

      const computerApi = Object.freeze({
        state(opts) { return callRpc('state', [opts]); },
        displays() { return callRpc('displays', []); },
        windows(opts) { return callRpc('windows', [opts]); },
        app(opts) { return callRpc('app', [opts]); },
        async snapshot(opts) {
          const res = await callRpc('snapshot', [opts]);
          if (res && typeof res === 'object' && Array.isArray(res.refs) && !Object.prototype.hasOwnProperty.call(res, 'elements')) {
            Object.defineProperty(res, 'elements', {
              enumerable: false,
              configurable: true,
              get() { return res.refs; },
            });
          }
          return res;
        },
        screenshot(opts) { return callRpc('screenshot', [opts]); },
        find(query) {
          assertVmActive();
          return findInCachedRefs(query);
        },
        click(target, opts) { return callRpc('click', [target, opts]); },
        doubleClick(target, opts) { return callRpc('doubleClick', [target, opts]); },
        rightClick(target, opts) { return callRpc('rightClick', [target, opts]); },
        drag(from, to, opts) { return callRpc('drag', [from, to, opts]); },
        scroll(targetOrCoords, opts) { return callRpc('scroll', [targetOrCoords, opts]); },
        type(text, opts) { return callRpc('type', [text, opts]); },
        fill(fields, opts) { return callRpc('fill', [fields, opts]); },
        select(target, value, opts) { return callRpc('select', [target, value, opts]); },
        menu(path, opts) { return callRpc('menu', [path, opts]); },
        selectFile(paths, opts) { return callRpc('selectFile', [paths, opts]); },
        ocr(opts) { return callRpc('ocr', [opts]); },
        locate(description, opts) { return callRpc('locate', [description, opts]); },
        press(chord, opts) { return callRpc('press', opts !== undefined ? [chord, opts] : [chord]); },
        async waitFor(matchOrFn, opts) {
          if (typeof matchOrFn === 'function') {
            const timeoutMs = Math.min(120000, Math.max(100, Number(opts && opts.timeoutMs) || 10000));
            const intervalMs = Math.min(5000, Math.max(50, Number(opts && opts.intervalMs) || 250));
            const deadline = Date.now() + timeoutMs;
            while (true) {
              assertVmActive();
              const val = await matchOrFn();
              assertVmActive();
              if (val) return val;
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                throw new Error('waitFor timed out after ' + timeoutMs + 'ms.');
              }
              await callRpc('sleep', [Math.min(intervalMs, remaining)]);
            }
          }
          return callRpc('waitFor', [matchOrFn, opts]);
        },
        clipboard: clipboardApi,
        sleep(ms) { return callRpc('sleep', [ms]); },
      });

      globalThis.state = {};
      globalThis.console = guestConsole;
      globalThis.computer = computerApi;

      return {
        setRefsJson(refsJson) {
          try {
            const parsed = JSON.parse(refsJson);
            cachedRefs = Array.isArray(parsed) ? parsed : [];
          } catch {
            cachedRefs = [];
          }
        },
        serializeResult,
      };
    })`,
    { filename: 'computer_repl_bootstrap.js' }
  ).runInContext(context);

  const vmControls = bootstrapFn({
    isActive() {
      return Boolean(activeCallId);
    },
    log(level, message) {
      if (!activeCallId) return;
      sendMessage({
        type: 'log',
        callId: activeCallId,
        level: String(level || 'log'),
        message: String(message ?? ''),
      });
    },
    rpc(method, argsJson, settle) {
      if (!activeCallId) {
        settle(false, 'computer SDK can only be called during an active computer_repl invocation.', 'NO_ACTIVE_CALL');
        return;
      }
      const rpcId = nextRpcId++;
      const callId = activeCallId;
      pendingRpcs.set(rpcId, { callId, settle });
      sendMessage({
        type: 'rpc',
        callId,
        rpcId,
        method: String(method),
        argsJson: String(argsJson || '[]'),
      });
    },
  });

  const compileScript = (code) => {
    const trimmed = String(code ?? '').trim();
    if (!trimmed) {
      return new vm.Script('(async () => undefined)()', { filename: 'computer_repl.js' });
    }
    try {
      return new vm.Script(`(async () => {\nreturn (\n${trimmed}\n);\n})()`, {
        filename: 'computer_repl.js',
      });
    } catch {
      return new vm.Script(`(async () => {\n${trimmed}\n})()`, {
        filename: 'computer_repl.js',
      });
    }
  };

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'sync-refs') {
      vmControls.setRefsJson(typeof msg.refsJson === 'string' ? msg.refsJson : '[]');
      return;
    }

    if (msg.type === 'rpc-result') {
      if (typeof msg.refsJson === 'string') {
        vmControls.setRefsJson(msg.refsJson);
      }
      const entry = pendingRpcs.get(msg.rpcId);
      if (!entry) return;
      pendingRpcs.delete(msg.rpcId);
      entry.settle(msg.ok === true, msg.ok === true ? msg.valueJson : msg.error, msg.errorCode);
      return;
    }

    if (msg.type === 'run') {
      const callId = String(msg.callId || '');
      const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0 ? msg.timeoutMs : 30000;
      if (typeof msg.refsJson === 'string') {
        vmControls.setRefsJson(msg.refsJson);
      }
      activeCallId = callId;
      try {
        const script = compileScript(msg.code);
        const promise = script.runInContext(context, { timeout: timeoutMs });
        const rawValue = await Promise.resolve(promise);
        const serialized = vmControls.serializeResult(rawValue);
        rejectPendingForCall(callId, 'computer_repl invocation ended.');
        if (activeCallId === callId) activeCallId = null;
        sendMessage({
          type: 'result',
          callId,
          ok: true,
          hasValue: Boolean(serialized.hasValue),
          valueJson: serialized.valueJson || '',
        });
      } catch (error) {
        rejectPendingForCall(callId, 'computer_repl invocation ended.');
        if (activeCallId === callId) activeCallId = null;
        sendMessage({
          type: 'result',
          callId,
          ok: false,
          error: String(error && error.message ? error.message : error),
          errorCode: error && error.code ? String(error.code) : undefined,
        });
      }
    }
  });

  process.on('disconnect', () => {
    process.exit(0);
  });

  process.on('unhandledRejection', () => {
    // Isolate stray unawaited guest promises so the worker remains responsive.
  });

  process.on('uncaughtException', (error) => {
    const callId = activeCallId;
    activeCallId = null;
    if (callId) {
      sendMessage({
        type: 'result',
        callId,
        ok: false,
        error: String(error && error.message ? error.message : error),
        errorCode: 'WORKER_CRASH',
      });
    }
    process.exit(1);
  });

  sendMessage({ type: 'ready' });
}

const getWorkerSource = () => `'use strict';\n(${runComputerReplWorker.toString()})(require);\n`;

if (typeof module === 'object' && module.exports) {
  module.exports = {
    runComputerReplWorker,
    getWorkerSource,
  };
}

if (
  typeof require === 'function' &&
  typeof module === 'object' &&
  require.main === module &&
  process.type !== 'browser' &&
  process.type !== 'renderer'
) {
  runComputerReplWorker(require);
}
