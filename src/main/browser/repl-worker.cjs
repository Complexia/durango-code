'use strict';

// Isolated child worker process for `browser_repl`.
// Zero external dependencies. Runs inside a stripped-env Node / Electron-as-Node
// child process forked by `repl.js`, executing guest scripts inside a hardened
// `node:vm` realm and brokering ONLY narrow serialized JSON-RPC messages over
// IPC. Parent terminates this worker with SIGKILL immediately on timeout or
// AbortSignal so infinite loops can never block Electron's main process.

function runBrowserReplWorker(req) {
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
  const hostTimers = new Map(); // timerId -> NodeJS.Timeout

  const clearAllHostTimers = () => {
    for (const handle of hostTimers.values()) {
      clearTimeout(handle);
    }
    hostTimers.clear();
  };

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
    name: 'browser_repl_worker',
    codeGeneration: { strings: false, wasm: false },
  });

  // Bootstrap all guest-visible APIs strictly inside the VM realm so guest code
  // never receives a direct reference to host-realm functions, objects,
  // Promises, or Error constructors (blocking constructor-chain escapes).
  const bootstrapFn = new vm.Script(
    `(function (__host) {
      'use strict';
      let activeTab = null;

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
        if (Array.isArray(value)) {
          return value.map((item) => encodeForRpc(item, seen));
        }
        const out = {};
        for (const key of Object.keys(value)) {
          const encoded = encodeForRpc(value[key], seen);
          if (encoded !== undefined) out[key] = encoded;
        }
        return out;
      };

      const serializeResult = (value) => {
        if (value === undefined) return { hasValue: false, valueJson: '' };
        try {
          const encoded = encodeForRpc(value, new WeakSet());
          return { hasValue: true, valueJson: JSON.stringify(encoded) };
        } catch {
          return { hasValue: true, valueJson: JSON.stringify(String(value)) };
        }
      };

      const formatArg = (arg) => {
        if (typeof arg === 'string') return arg;
        if (arg === undefined) return 'undefined';
        if (arg === null) return 'null';
        if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint' || typeof arg === 'symbol') {
          return String(arg);
        }
        if (typeof arg === 'function') {
          return arg.name ? '[Function: ' + arg.name + ']' : '[Function (anonymous)]';
        }
        if (arg instanceof Error) {
          const name = arg.name || 'Error';
          return arg.message ? name + ': ' + arg.message : name;
        }
        const tag = Object.prototype.toString.call(arg);
        if (tag === '[object RegExp]') return String(arg);
        if (tag === '[object Date]') {
          return Number.isNaN(arg.getTime()) ? 'Invalid Date' : arg.toISOString();
        }
        if (tag === '[object Set]') {
          const items = Array.from(arg).map((v) => formatArg(v));
          return 'Set(' + arg.size + ') { ' + items.join(', ') + ' }';
        }
        if (tag === '[object Map]') {
          const pairs = Array.from(arg.entries()).map(([k, v]) => formatArg(k) + ' => ' + formatArg(v));
          return 'Map(' + arg.size + ') { ' + pairs.join(', ') + ' }';
        }
        try {
          const seen = new WeakSet();
          return JSON.stringify(
            arg,
            (_key, val) => {
              if (typeof val === 'bigint') return val.toString();
              if (typeof val === 'symbol') return String(val);
              if (typeof val === 'function') return val.name ? '[Function: ' + val.name + ']' : '[Function (anonymous)]';
              if (val instanceof Error) {
                const name = val.name || 'Error';
                return val.message ? name + ': ' + val.message : name;
              }
              const valTag = Object.prototype.toString.call(val);
              if (valTag === '[object RegExp]') return String(val);
              if (valTag === '[object Set]') return Array.from(val);
              if (valTag === '[object Map]') return Object.fromEntries(Array.from(val.entries()));
              if (val && typeof val === 'object') {
                if (seen.has(val)) return '[Circular]';
                seen.add(val);
              }
              return val;
            },
            2
          );
        } catch {
          return String(arg);
        }
      };

      const callRpc = (method, payload) =>
        new Promise((resolve, reject) => {
          let payloadJson = '{}';
          try {
            payloadJson = JSON.stringify(encodeForRpc(payload, new WeakSet()));
          } catch (err) {
            reject(
              new Error(
                'Could not serialize arguments for ' +
                  method +
                  ': ' +
                  String(err && err.message ? err.message : err)
              )
            );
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
                  reject(
                    new Error(
                      'Invalid RPC payload: ' +
                        String(parseErr && parseErr.message ? parseErr.message : parseErr)
                    )
                  );
                }
              }
            } else {
              const e = new Error(String(body || method + ' failed.'));
              if (code) e.code = String(code);
              reject(e);
            }
          });
        });

      const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.prototype.toString.call(v) !== '[object RegExp]';

      const extractTabId = (value) => {
        if (value === null || value === undefined || value === '') return null;
        if (typeof value === 'string') return value.trim() || null;
        if (isPlainObj(value)) {
          if (typeof value.tabId === 'string' && value.tabId.trim()) return value.tabId.trim();
          if (typeof value.tab === 'string' && value.tab.trim()) return value.tab.trim();
          if (typeof value.id === 'string' && value.id.trim()) return value.id.trim();
          return undefined;
        }
        return String(value).trim() || null;
      };

      const withTab = (args) => {
        const out = isPlainObj(args) ? Object.assign({}, args) : {};
        if (out.tab !== undefined) {
          const extracted = extractTabId(out.tab);
          if (typeof extracted === 'string') {
            out.tab = extracted;
          } else if (extracted === null) {
            delete out.tab;
          }
        }
        if (out.tab === undefined && activeTab) {
          out.tab = activeTab;
        }
        return out;
      };

      const runTool = (tool, args) => callRpc('run_tool', { tool, args: args || {} });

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

      const doOpen = async (urlOrOpts, opts) => {
        let args;
        if (typeof urlOrOpts === 'string') {
          args = Object.assign({}, isPlainObj(opts) ? opts : {}, { url: urlOrOpts });
        } else if (isPlainObj(urlOrOpts)) {
          args = Object.assign({}, urlOrOpts, isPlainObj(opts) ? opts : {});
        } else {
          args = isPlainObj(opts) ? Object.assign({}, opts) : {};
        }
        const res = await runTool('browser_open', args);
        if (res && typeof res.tabId === 'string' && res.tabId) {
          activeTab = res.tabId;
        }
        return res;
      };

      const doClose = async (tabOrOpts) => {
        let explicitTab;
        if (tabOrOpts !== undefined && tabOrOpts !== null && tabOrOpts !== '') {
          const extracted = extractTabId(tabOrOpts);
          if (extracted === undefined) {
            throw new TypeError(
              'browser.close() expects a tab id string (e.g. "t1", "c1") or the object returned by browser.open().'
            );
          }
          explicitTab = extracted || undefined;
        }
        const targetTab = explicitTab || activeTab || undefined;
        const args = targetTab ? { tab: targetTab } : {};
        const res = await runTool('browser_close', args);
        if (!explicitTab || explicitTab === activeTab) {
          activeTab = null;
        }
        return res;
      };

      const doSleep = (ms) => callRpc('sleep', { ms });

      const MAX_GUEST_TIMERS = 64;
      const MAX_GUEST_TIMER_MS = 120000;
      let nextTimerId = 1;
      const activeTimers = new Map();

      const guestClearTimeout = (id) => {
        const numId = Number(id);
        const entry = activeTimers.get(numId);
        if (entry) {
          entry.cancelled = true;
          activeTimers.delete(numId);
          try {
            __host.clearTimer(numId);
          } catch {
            // ignore
          }
        }
      };

      const guestSetTimeout = (fn, ms, ...args) => {
        if (typeof fn !== 'function') {
          throw new TypeError('setTimeout requires a function callback (string evaluation is disabled).');
        }
        if (activeTimers.size >= MAX_GUEST_TIMERS) {
          throw new Error('Too many active setTimeout timers in browser_repl.');
        }
        const id = nextTimerId++;
        const entry = { cancelled: false };
        activeTimers.set(id, entry);
        const rawDelay = Number(ms);
        const delay = Number.isFinite(rawDelay)
          ? Math.min(MAX_GUEST_TIMER_MS, Math.max(0, Math.round(rawDelay)))
          : 0;
        __host.setTimer(id, delay, () => {
          activeTimers.delete(id);
          if (entry.cancelled || !__host.isActive()) return;
          try {
            fn(...args);
          } catch {
            // Keep timer callback failures isolated so the worker stays responsive.
          }
        });
        return id;
      };

      const clearAllGuestTimers = () => {
        for (const [id, entry] of activeTimers.entries()) {
          entry.cancelled = true;
          try {
            __host.clearTimer(id);
          } catch {
            // ignore
          }
        }
        activeTimers.clear();
      };

      const attachTextToString = (obj) => {
        if (obj && typeof obj === 'object' && typeof obj.text === 'string') {
          Object.defineProperty(obj, 'toString', {
            value() {
              return this.text;
            },
            writable: false,
            enumerable: false,
            configurable: true,
          });
        }
        return obj;
      };

      const serializeEvaluateExpression = (expression, hasArg, fnArg) => {
        if (typeof expression === 'function') {
          const fnSrc = Function.prototype.toString.call(expression);
          if (hasArg) {
            const encodedArg = encodeForRpc(fnArg, new WeakSet());
            return '(' + fnSrc + ')(' + JSON.stringify(encodedArg === undefined ? null : encodedArg) + ')';
          }
          return '(' + fnSrc + ')()';
        }
        return expression;
      };

      const browserApi = Object.freeze({
        status(opts) {
          return runTool('browser_status', isPlainObj(opts) ? opts : {});
        },
        open(url, opts) {
          return doOpen(url, opts);
        },
        close(tab) {
          return doClose(tab);
        },
        async parallel(urlsOrOpts, opts) {
          let args;
          if (Array.isArray(urlsOrOpts)) {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { urls: urlsOrOpts });
          } else if (isPlainObj(urlsOrOpts)) {
            args = Object.assign({}, urlsOrOpts);
          } else {
            args = { urls: [] };
          }
          const res = await runTool('browser_parallel', args);
          return attachTextToString(res);
        },
        sleep(ms) {
          return doSleep(ms);
        },
      });

      // Locators only build a semantic target in the guest. Resolve it afresh
      // through the usual tool dispatch, including its tab and access checks.
      const locatorOptions = (opts, allowed) => {
        if (opts === undefined) return {};
        if (!isPlainObj(opts) || Object.keys(opts).some(key => !allowed.includes(key))) {
          throw new TypeError('Expected locator options with only: ' + allowed.join(', '));
        }
        return { ...opts };
      };
      const locatorString = (value, label) => {
        if (typeof value !== 'string' || !value.trim()) throw new TypeError(label + ' must be a non-empty string.');
        return value.trim();
      };
      const roleTarget = (role, opts) => {
        const { name, exact } = locatorOptions(opts, ['name', 'exact']);
        if (exact !== undefined && exact !== true) throw new TypeError('Role locators require exact name matching.');
        const target = { role: locatorString(role, 'role') };
        if (name !== undefined) target.name = locatorString(name, 'name');
        return target;
      };
      const roleLocator = (spec, tab) => {
        const target = () => {
          if (spec.text) throw new TypeError('Follow filter({ hasText }) with getByRole() for the child control.');
          return { ...spec, strict: true, exactRole: true };
        };
        const options = (opts, allowed = ['snapshot']) => {
          if (!tab && activeTab) throw new Error('Tab changed. Create a new locator on the selected tab.');
          return { ...locatorOptions(opts, allowed), tab };
        };
        const position = (nth) => {
          if (!Number.isSafeInteger(nth) || nth < 0) throw new TypeError('nth needs a zero-based integer.');
          if (spec.nth !== undefined || spec.text) throw new TypeError('Use nth once, on the final control.');
          return roleLocator({ ...spec, nth }, tab);
        };
        const fill = (field, opts) => pageApi.fill([{ ...target(), ...field }], options(opts, ['snapshot', 'submit', 'submitQuery', 'submitRef']));
        return Object.freeze({
          filter(opts) {
            if (spec.text || spec.within || spec.nth !== undefined) throw new TypeError('Filter the parent role once, before getByRole().');
            const { hasText } = locatorOptions(opts, ['hasText']);
            return roleLocator({ ...spec, text: locatorString(hasText, 'hasText') }, tab);
          },
          getByRole(role, opts) {
            if (spec.within || spec.nth !== undefined) throw new TypeError('Use one parent role and apply nth to the final control.');
            return roleLocator({ ...roleTarget(role, opts), within: spec }, tab);
          },
          nth: position,
          first() { return position(0); },
          click(opts) {
            return pageApi.click(target(), options(opts, ['snapshot', 'button', 'modifiers', 'double', 'captureClipboard']));
          },
          hover() { return pageApi.hover(target(), options()); },
          scrollIntoView() { return pageApi.scroll({ ...target(), ...options(), intoView: true }); },
          fill(value, opts) {
            if (typeof value !== 'string') throw new TypeError('fill needs a string value.');
            return fill({ value }, opts);
          },
          check(opts) { return fill({ checked: true }, opts); },
          uncheck(opts) { return fill({ checked: false }, opts); },
          selectOption(values, opts) {
            const list = Array.isArray(values) ? Array.from(values) : [values];
            if (!list.length || !list.every(value => typeof value === 'string')) throw new TypeError('selectOption needs a string or string array.');
            return pageApi.select(target(), list, options(opts));
          },
        });
      };

      const pageApi = {
        getByRole(role, opts) {
          return roleLocator(roleTarget(role, opts), activeTab);
        },
        get tab() {
          return activeTab;
        },
        use(tabId) {
          if (tabId === null || tabId === undefined || tabId === '') {
            activeTab = null;
            return activeTab;
          }
          const extracted = extractTabId(tabId);
          if (extracted === undefined) {
            throw new TypeError(
              'page.use() expects a tab id string (e.g. "t1", "c1") or the object returned by browser.open().'
            );
          }
          activeTab = extracted;
          return activeTab;
        },
        open(url, opts) {
          return doOpen(url, opts);
        },
        navigate(urlOrOpts, opts) {
          let args;
          if (typeof urlOrOpts === 'string') {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { url: urlOrOpts });
          } else if (isPlainObj(urlOrOpts)) {
            args = Object.assign({}, urlOrOpts, isPlainObj(opts) ? opts : {});
          } else {
            args = isPlainObj(opts) ? Object.assign({}, opts) : {};
          }
          return runTool('browser_navigate', withTab(args));
        },
        async snapshot(opts) {
          const res = await runTool('browser_snapshot', withTab(isPlainObj(opts) ? opts : {}));
          return attachTextToString(res);
        },
        async screenshot(opts) {
          const args = isPlainObj(opts) ? Object.assign({}, opts, { screenshot: true }) : { screenshot: true };
          const res = await runTool('browser_snapshot', withTab(args));
          return attachTextToString(res);
        },
        async text(opts) {
          const args = isPlainObj(opts) ? Object.assign({}, opts, { mode: 'text' }) : { mode: 'text' };
          const res = await runTool('browser_snapshot', withTab(args));
          return attachTextToString(res);
        },
        async find(query, opts) {
          let args;
          if (isPlainObj(query) && opts === undefined) {
            args = Object.assign({}, query);
            if (args.interactiveOnly === undefined && args.interactive_only === undefined) {
              args.interactiveOnly = true;
            }
          } else {
            const extra = isPlainObj(opts) ? opts : {};
            const interactiveOnly =
              extra.interactiveOnly !== undefined
                ? extra.interactiveOnly
                : extra.interactive_only !== undefined
                  ? extra.interactive_only
                  : true;
            args = Object.assign({}, extra, { query, interactiveOnly });
          }
          const res = await runTool('browser_snapshot', withTab(args));
          return attachTextToString({
            text: res && typeof res.text === 'string' ? res.text : '',
            refs: res && Array.isArray(res.refs) ? res.refs : [],
            ...(res?.nextCursor ? { nextCursor: res.nextCursor } : {}),
          });
        },
        click(refOrPt, opts) {
          let args;
          if (typeof refOrPt === 'string') {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { ref: refOrPt });
          } else if (isPlainObj(refOrPt)) {
            args = Object.assign({}, refOrPt, isPlainObj(opts) ? opts : {});
          } else {
            args = isPlainObj(opts) ? Object.assign({}, opts) : {};
          }
          return runTool('browser_click', withTab(args));
        },
        fill(fields, opts) {
          let args;
          if (Array.isArray(fields)) {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { fields });
          } else if (isPlainObj(fields)) {
            args = Object.assign({}, fields, isPlainObj(opts) ? opts : {});
          } else {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { fields });
          }
          return runTool('browser_fill', withTab(args));
        },
        type(ref, text, opts) {
          let args;
          if (isPlainObj(ref)) {
            if (text === undefined) {
              args = Object.assign({}, ref);
            } else if (typeof text === 'string') {
              args = Object.assign({}, ref, isPlainObj(opts) ? opts : {}, { text });
            } else {
              args = Object.assign({}, ref, isPlainObj(text) ? text : {});
            }
          } else {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { ref, text });
          }
          return runTool('browser_type', withTab(args));
        },
        select(ref, values, opts) {
          let args;
          if (isPlainObj(ref)) {
            if (values === undefined) {
              args = Object.assign({}, ref);
              if (typeof args.values === 'string') args.values = [args.values];
            } else {
              const list = Array.isArray(values) ? values : [String(values)];
              args = Object.assign({}, ref, isPlainObj(opts) ? opts : {}, { values: list });
            }
          } else {
            const list = Array.isArray(values) ? values : values !== undefined ? [String(values)] : [];
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { ref, values: list });
          }
          return runTool('browser_select', withTab(args));
        },
        press(key, opts) {
          let args;
          if (isPlainObj(key) && opts === undefined) {
            args = Object.assign({}, key);
          } else {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { key });
          }
          return runTool('browser_press', withTab(args));
        },
        hover(refOrPt, opts) {
          let args;
          if (typeof refOrPt === 'string') {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { ref: refOrPt });
          } else if (isPlainObj(refOrPt)) {
            args = Object.assign({}, refOrPt, isPlainObj(opts) ? opts : {});
          } else {
            args = isPlainObj(opts) ? Object.assign({}, opts) : {};
          }
          return runTool('browser_hover', withTab(args));
        },
        drag(fromOrArgs, toOrOpts, maybeOpts) {
          let args;
          const looksLikeCombinedDragArgs = (obj) =>
            isPlainObj(obj) &&
            (obj.from !== undefined ||
              obj.from_ref !== undefined ||
              obj.fromRef !== undefined ||
              obj.from_query !== undefined ||
              obj.fromQuery !== undefined ||
              obj.from_role !== undefined ||
              obj.fromRole !== undefined ||
              obj.from_name !== undefined ||
              obj.fromName !== undefined ||
              obj.from_x !== undefined ||
              obj.fromX !== undefined ||
              obj.to !== undefined ||
              obj.to_ref !== undefined ||
              obj.toRef !== undefined ||
              obj.to_query !== undefined ||
              obj.toQuery !== undefined ||
              obj.to_role !== undefined ||
              obj.toRole !== undefined ||
              obj.to_name !== undefined ||
              obj.toName !== undefined ||
              obj.to_x !== undefined ||
              obj.toX !== undefined);
          if (looksLikeCombinedDragArgs(fromOrArgs) && maybeOpts === undefined) {
            args = Object.assign({}, fromOrArgs, isPlainObj(toOrOpts) ? toOrOpts : {});
          } else {
            args = Object.assign({}, isPlainObj(maybeOpts) ? maybeOpts : {});
            if (typeof fromOrArgs === 'string') {
              args.from_ref = fromOrArgs;
            } else if (isPlainObj(fromOrArgs)) {
              args.from = fromOrArgs;
            }
            if (typeof toOrOpts === 'string') {
              args.to_ref = toOrOpts;
            } else if (isPlainObj(toOrOpts)) {
              args.to = toOrOpts;
            }
          }
          return runTool('browser_drag', withTab(args));
        },
        scroll(opts) {
          return runTool('browser_scroll', withTab(isPlainObj(opts) ? opts : {}));
        },
        upload(ref, files, opts) {
          let args;
          if (isPlainObj(ref)) {
            if (files === undefined) {
              args = Object.assign({}, ref);
              if (typeof args.files === 'string') args.files = [args.files];
            } else {
              const list = Array.isArray(files) ? files : [String(files)];
              args = Object.assign({}, ref, isPlainObj(opts) ? opts : {}, { files: list });
            }
          } else {
            const list = Array.isArray(files) ? files : files !== undefined ? [String(files)] : [];
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { ref, files: list });
          }
          return runTool('browser_upload', withTab(args));
        },
        evaluate(expression, argOrOpts, maybeOpts) {
          let args;
          if (typeof expression === 'function') {
            const hasFnArg = arguments.length >= 3 || (arguments.length === 2 && expression.length > 0);
            const exprStr = serializeEvaluateExpression(expression, hasFnArg, argOrOpts);
            const extraOpts = hasFnArg
              ? isPlainObj(maybeOpts)
                ? maybeOpts
                : {}
              : isPlainObj(argOrOpts)
                ? argOrOpts
                : {};
            args = Object.assign({}, extraOpts, { expression: exprStr });
          } else if (isPlainObj(expression) && argOrOpts === undefined) {
            args = Object.assign({}, expression);
            if (typeof args.expression === 'function') {
              args.expression = serializeEvaluateExpression(args.expression, false, undefined);
            }
          } else {
            args = Object.assign({}, isPlainObj(argOrOpts) ? argOrOpts : {}, { expression });
          }
          return runTool('browser_evaluate', withTab(args));
        },
        eval(expression, argOrOpts, maybeOpts) {
          if (arguments.length >= 3) return pageApi.evaluate(expression, argOrOpts, maybeOpts);
          if (arguments.length === 2) return pageApi.evaluate(expression, argOrOpts);
          return pageApi.evaluate(expression);
        },
        waitFor(opts) {
          const args =
            typeof opts === 'string' ? { text: opts } : isPlainObj(opts) ? Object.assign({}, opts) : {};
          return runTool('browser_wait_for', withTab(args));
        },
        dialog(accept, promptText, opts) {
          let args;
          if (isPlainObj(accept) && promptText === undefined) {
            args = Object.assign({}, accept);
          } else if (isPlainObj(promptText) && opts === undefined) {
            args = Object.assign({}, promptText, { accept: Boolean(accept) });
          } else {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { accept: Boolean(accept) });
            if (promptText !== undefined) args.promptText = String(promptText);
          }
          return runTool('browser_dialog', withTab(args));
        },
        console(opts) {
          return runTool('browser_console', withTab(isPlainObj(opts) ? opts : {}));
        },
        async network(opts) {
          const args =
            typeof opts === 'string'
              ? { urlIncludes: opts }
              : isPlainObj(opts)
                ? Object.assign({}, opts)
                : {};
          const res = await runTool('browser_network', withTab(args));
          return attachTextToString(res);
        },
        async clipboard(opts) {
          const args =
            typeof opts === 'string'
              ? { action: opts }
              : isPlainObj(opts)
                ? Object.assign({}, opts)
                : {};
          const res = await runTool('browser_clipboard', withTab(args));
          return attachTextToString(res);
        },
        async api(urlOrOpts, opts) {
          let args;
          if (typeof urlOrOpts === 'string') {
            args = Object.assign({ action: 'call' }, isPlainObj(opts) ? opts : {}, { url: urlOrOpts });
          } else if (isPlainObj(urlOrOpts)) {
            args = Object.assign({}, urlOrOpts);
          } else {
            args = { action: 'discover' };
          }
          const res = await runTool('browser_api', withTab(args));
          return attachTextToString(res);
        },
        async discoverApi(opts) {
          const args = Object.assign({ action: 'discover' }, isPlainObj(opts) ? opts : {});
          const res = await runTool('browser_api', withTab(args));
          return attachTextToString(res);
        },
        async parallel(urlsOrOpts, opts) {
          let args;
          if (Array.isArray(urlsOrOpts)) {
            args = Object.assign({}, isPlainObj(opts) ? opts : {}, { urls: urlsOrOpts });
          } else if (isPlainObj(urlsOrOpts)) {
            args = Object.assign({}, urlsOrOpts);
          } else {
            args = { urls: [] };
          }
          const res = await runTool('browser_parallel', args);
          return attachTextToString(res);
        },
        resize(opts) {
          return runTool('browser_resize', withTab(isPlainObj(opts) ? opts : {}));
        },
        close(tab) {
          return doClose(tab);
        },
        sleep(ms) {
          return doSleep(ms);
        },
      };
      Object.freeze(pageApi);

      globalThis.state = {};
      Object.defineProperty(globalThis, 'console', {
        value: guestConsole,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(globalThis, 'browser', {
        value: browserApi,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(globalThis, 'page', {
        value: pageApi,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(globalThis, 'sleep', {
        value: doSleep,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(globalThis, 'setTimeout', {
        value: guestSetTimeout,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(globalThis, 'clearTimeout', {
        value: guestClearTimeout,
        writable: false,
        enumerable: true,
        configurable: false,
      });

      return {
        setActiveTab(tabId) {
          if (typeof tabId === 'string' && tabId.trim()) {
            activeTab = tabId.trim();
          }
        },
        clearActiveTabIf(tabIds) {
          if (activeTab && Array.isArray(tabIds) && tabIds.includes(activeTab)) {
            activeTab = null;
          }
        },
        getActiveTab() {
          return activeTab;
        },
        clearTimers: clearAllGuestTimers,
        serializeResult,
      };
    })`,
    { filename: 'browser_repl_bootstrap.js' }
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
    setTimer(id, delayMs, onFire) {
      if (!activeCallId) return;
      const timerId = Number(id);
      const ms = Number.isFinite(Number(delayMs)) ? Math.min(120000, Math.max(0, Math.round(Number(delayMs)))) : 0;
      const callId = activeCallId;
      const handle = setTimeout(() => {
        hostTimers.delete(timerId);
        if (activeCallId !== callId) return;
        try {
          onFire();
        } catch {
          // ignore
        }
      }, ms);
      handle.unref?.();
      hostTimers.set(timerId, handle);
    },
    clearTimer(id) {
      const timerId = Number(id);
      const handle = hostTimers.get(timerId);
      if (handle) {
        clearTimeout(handle);
        hostTimers.delete(timerId);
      }
    },
    rpc(method, payloadJson, settle) {
      if (!activeCallId) {
        settle(
          false,
          'browser/page SDK can only be called during an active browser_repl invocation.',
          'NO_ACTIVE_CALL'
        );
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
        payloadJson: String(payloadJson || '{}'),
      });
    },
  });

  // ---- Lightweight JS lexer & top-level declaration persister ---------------
  // Allows top-level `const`/`let`/`var`/`function`/`class` bindings to persist
  // across REPL calls inside the persistent VM context while also supporting
  // top-level `await`, explicit `return`, and last-expression return.

  const REGEX_PRECEDING_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
    'new', 'await', 'yield', 'else', 'do', 'instanceof',
  ]);

  const CONTINUATION_PREV_PUNCT = new Set([
    '=', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '?', ':',
    '.', '?.', '=>', ',', '&', '|', '^', '<', '>', '<=', '>=',
    '==', '!=', '===', '!==', '<<', '>>', '>>>', '+=', '-=', '*=', '/=',
    '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  ]);

  const CONTINUATION_PREV_KEYWORDS = new Set([
    'await', 'new', 'typeof', 'void', 'delete', 'in', 'instanceof',
    'return', 'throw', 'yield', 'case', 'of',
  ]);

  const CONTINUATION_NEXT_PUNCT = new Set([
    '.', '?.', '?', ':', '&&', '||', '??', '+', '-', '*', '/', '%', '**',
    '==', '!=', '===', '!==', '<', '>', '<=', '>=', '=>', '(', '[',
    '&', '|', '^', '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=',
  ]);

  const CONTINUATION_NEXT_KEYWORDS = new Set(['in', 'instanceof']);

  const STATEMENT_START_KEYWORDS = new Set([
    'return', 'throw', 'if', 'for', 'while', 'do', 'switch', 'try',
    'const', 'let', 'var', 'function', 'class', 'break', 'continue',
    'debugger', 'export', 'import',
  ]);

  const RESERVED_GLOBALS = new Set([
    'browser',
    'page',
    'console',
    'sleep',
    'setTimeout',
    'clearTimeout',
    'globalThis',
    'undefined',
  ]);

  const isIdentStart = (ch) =>
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$' ||
    ch.charCodeAt(0) > 127;

  const isIdentPart = (ch) =>
    isIdentStart(ch) || (ch >= '0' && ch <= '9');

  const tokenizeJs = (src) => {
    const tokens = [];
    const len = src.length;
    let i = 0;
    let sawNewline = false;
    let braceDepth = 0;
    const templateBraceStack = [];

    const canStartRegex = () => {
      if (tokens.length === 0) return true;
      const prev = tokens[tokens.length - 1];
      if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
      if (prev.type === 'number' || prev.type === 'string' || prev.type === 'template' || prev.type === 'regex') {
        return false;
      }
      if (prev.type === 'punct') {
        if (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--') {
          return false;
        }
        return true;
      }
      return true;
    };

    const readTemplateChunk = (startIdx) => {
      let j = startIdx;
      while (j < len) {
        const ch = src[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === '`') {
          j += 1;
          return { end: j, openedExpr: false };
        }
        if (ch === '$' && src[j + 1] === '{') {
          j += 2;
          return { end: j, openedExpr: true };
        }
        j += 1;
      }
      return { end: j, openedExpr: false };
    };

    while (i < len) {
      const ch = src[i];

      // Whitespace
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        i += 1;
        continue;
      }
      if (ch === '\n') {
        sawNewline = true;
        i += 1;
        continue;
      }

      // Single-line comment
      if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i += 1;
        continue;
      }

      // Multi-line comment
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') sawNewline = true;
          i += 1;
        }
        i = Math.min(len, i + 2);
        continue;
      }

      const start = i;
      const newlineBefore = sawNewline;
      sawNewline = false;

      // Strings
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < len) {
          if (src[i] === '\\') {
            i += 2;
            continue;
          }
          if (src[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        tokens.push({ type: 'string', value: src.slice(start, i), start, end: i, newlineBefore });
        continue;
      }

      // Template literal start
      if (ch === '`') {
        const chunk = readTemplateChunk(i + 1);
        i = chunk.end;
        tokens.push({ type: 'template', value: src.slice(start, i), start, end: i, newlineBefore });
        if (chunk.openedExpr) {
          templateBraceStack.push(braceDepth);
          braceDepth += 1;
        }
        continue;
      }

      // Template literal expression close `}`
      if (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth - 1) {
        templateBraceStack.pop();
        braceDepth -= 1;
        const chunk = readTemplateChunk(i + 1);
        i = chunk.end;
        tokens.push({ type: 'template', value: src.slice(start, i), start, end: i, newlineBefore });
        if (chunk.openedExpr) {
          templateBraceStack.push(braceDepth);
          braceDepth += 1;
        }
        continue;
      }

      // Regex literal
      if (ch === '/' && canStartRegex()) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const c = src[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === '[') {
            inClass = true;
            i += 1;
            continue;
          }
          if (c === ']') {
            inClass = false;
            i += 1;
            continue;
          }
          if (c === '/' && !inClass) {
            i += 1;
            while (i < len && isIdentPart(src[i])) i += 1;
            break;
          }
          if (c === '\n') break;
          i += 1;
        }
        tokens.push({ type: 'regex', value: src.slice(start, i), start, end: i, newlineBefore });
        continue;
      }

      // Numbers
      if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
        i += 1;
        while (i < len && (isIdentPart(src[i]) || src[i] === '.' || ((src[i] === '+' || src[i] === '-') && (src[i - 1] === 'e' || src[i - 1] === 'E')))) {
          i += 1;
        }
        tokens.push({ type: 'number', value: src.slice(start, i), start, end: i, newlineBefore });
        continue;
      }

      // Identifiers / keywords
      if (isIdentStart(ch)) {
        i += 1;
        while (i < len && isIdentPart(src[i])) i += 1;
        tokens.push({ type: 'ident', value: src.slice(start, i), start, end: i, newlineBefore });
        continue;
      }

      // Multi-char punctuators
      const four = src.slice(i, i + 4);
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      let punct = ch;
      if (four === '>>>=') {
        punct = four;
      } else if (
        three === '...' || three === '===' || three === '!==' ||
        three === '>>>' || three === '<<=' || three === '>>=' ||
        three === '**=' || three === '&&=' || three === '||=' || three === '??='
      ) {
        punct = three;
      } else if (
        two === '=>' || two === '==' || two === '!=' || two === '<=' || two === '>=' ||
        two === '&&' || two === '||' || two === '??' || two === '?.' || two === '++' ||
        two === '--' || two === '**' || two === '<<' || two === '>>' || two === '+=' ||
        two === '-=' || two === '*=' || two === '/=' || two === '%=' || two === '&=' ||
        two === '|=' || two === '^='
      ) {
        punct = two;
      }
      i += punct.length;
      if (punct === '{') braceDepth += 1;
      else if (punct === '}') braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ type: 'punct', value: punct, start, end: i, newlineBefore });
    }

    return tokens;
  };

  const analyzeTopLevel = (src) => {
    const tokens = tokenizeJs(src);
    const edits = []; // { start, end, replacement }
    const varNames = []; // const/let/var/class names
    const fnNames = []; // function names
    const seenNames = new Set();

    const addVarName = (name) => {
      if (!name || RESERVED_GLOBALS.has(name) || seenNames.has(name)) return;
      seenNames.add(name);
      varNames.push(name);
    };
    const addFnName = (name) => {
      if (!name || RESERVED_GLOBALS.has(name) || seenNames.has(name)) return;
      seenNames.add(name);
      fnNames.push(name);
    };

    const skipBalanced = (idx, openCh, closeCh) => {
      let depth = 0;
      let j = idx;
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.type === 'punct' && t.value === openCh) depth += 1;
        else if (t.type === 'punct' && t.value === closeCh) {
          depth -= 1;
          if (depth === 0) return j + 1;
        }
        j += 1;
      }
      return j;
    };

    const skipExprUntil = (idx, stopPuncts) => {
      let brace = 0;
      let paren = 0;
      let bracket = 0;
      let j = idx;
      while (j < tokens.length) {
        const t = tokens[j];
        if (brace === 0 && paren === 0 && bracket === 0) {
          if (t.type === 'punct' && stopPuncts.has(t.value)) return j;
          if (j > idx && t.newlineBefore && stopPuncts.has(';')) {
            const prev = tokens[j - 1];
            const prevContinues =
              (prev.type === 'punct' && CONTINUATION_PREV_PUNCT.has(prev.value)) ||
              (prev.type === 'ident' && CONTINUATION_PREV_KEYWORDS.has(prev.value));
            const nextContinues =
              (t.type === 'punct' && CONTINUATION_NEXT_PUNCT.has(t.value)) ||
              (t.type === 'ident' && CONTINUATION_NEXT_KEYWORDS.has(t.value));
            if (!prevContinues && !nextContinues) return j;
          }
        }
        if (t.type === 'punct') {
          if (t.value === '{') brace += 1;
          else if (t.value === '}') {
            if (brace === 0 && stopPuncts.has('}')) return j;
            brace = Math.max(0, brace - 1);
          } else if (t.value === '(') paren += 1;
          else if (t.value === ')') {
            if (paren === 0 && stopPuncts.has(')')) return j;
            paren = Math.max(0, paren - 1);
          } else if (t.value === '[') bracket += 1;
          else if (t.value === ']') {
            if (bracket === 0 && stopPuncts.has(']')) return j;
            bracket = Math.max(0, bracket - 1);
          }
        }
        j += 1;
      }
      return j;
    };

    const parseBindingPattern = (idx) => {
      if (idx >= tokens.length) return idx;
      const t = tokens[idx];
      if (t.type === 'ident') {
        addVarName(t.value);
        return idx + 1;
      }
      if (t.type === 'punct' && t.value === '[') {
        let j = idx + 1;
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.type === 'punct' && cur.value === ']') return j + 1;
          if (cur.type === 'punct' && cur.value === ',') {
            j += 1;
            continue;
          }
          if (cur.type === 'punct' && cur.value === '...') j += 1;
          j = parseBindingPattern(j);
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '=') {
            j = skipExprUntil(j + 1, new Set([',', ']']));
          }
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ',') {
            j += 1;
          }
        }
        return j;
      }
      if (t.type === 'punct' && t.value === '{') {
        let j = idx + 1;
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.type === 'punct' && cur.value === '}') return j + 1;
          if (cur.type === 'punct' && cur.value === ',') {
            j += 1;
            continue;
          }
          if (cur.type === 'punct' && cur.value === '...') {
            j = parseBindingPattern(j + 1);
          } else if (cur.type === 'punct' && cur.value === '[') {
            j = skipBalanced(j, '[', ']');
            if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ':') {
              j = parseBindingPattern(j + 1);
            }
          } else if (cur.type === 'ident' || cur.type === 'string' || cur.type === 'number') {
            if (j + 1 < tokens.length && tokens[j + 1].type === 'punct' && tokens[j + 1].value === ':') {
              j = parseBindingPattern(j + 2);
            } else {
              if (cur.type === 'ident') addVarName(cur.value);
              j += 1;
            }
          } else {
            j += 1;
          }
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '=') {
            j = skipExprUntil(j + 1, new Set([',', '}']));
          }
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ',') {
            j += 1;
          }
        }
        return j;
      }
      return idx + 1;
    };

    const statements = []; // { startIdx, endIdx }
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (t.type === 'punct' && t.value === ';') {
        i += 1;
        continue;
      }

      const stmtStart = i;

      // Top-level const / let / var
      if (
        t.type === 'ident' &&
        (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
        i + 1 < tokens.length &&
        (tokens[i + 1].type === 'ident' ||
          (tokens[i + 1].type === 'punct' && (tokens[i + 1].value === '{' || tokens[i + 1].value === '[')))
      ) {
        if (t.value === 'const' || t.value === 'let') {
          edits.push({ start: t.start, end: t.end, replacement: 'var' });
        }
        let j = i + 1;
        while (j < tokens.length) {
          j = parseBindingPattern(j);
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '=') {
            j = skipExprUntil(j + 1, new Set([',', ';']));
          }
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ',') {
            j += 1;
            continue;
          }
          if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ';') {
            j += 1;
          }
          break;
        }
        statements.push({ startIdx: stmtStart, endIdx: j });
        i = j;
        continue;
      }

      // Top-level function / async function
      if (
        (t.type === 'ident' && t.value === 'function') ||
        (t.type === 'ident' &&
          t.value === 'async' &&
          i + 1 < tokens.length &&
          tokens[i + 1].type === 'ident' &&
          tokens[i + 1].value === 'function' &&
          !tokens[i + 1].newlineBefore)
      ) {
        let j = t.value === 'async' ? i + 2 : i + 1;
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '*') j += 1;
        if (j < tokens.length && tokens[j].type === 'ident') {
          addFnName(tokens[j].value);
          j += 1;
        }
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '(') {
          j = skipBalanced(j, '(', ')');
        }
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '{') {
          j = skipBalanced(j, '{', '}');
        }
        statements.push({ startIdx: stmtStart, endIdx: j });
        i = j;
        continue;
      }

      // Top-level class
      if (t.type === 'ident' && t.value === 'class' && i + 1 < tokens.length && tokens[i + 1].type === 'ident') {
        const className = tokens[i + 1].value;
        addVarName(className);
        edits.push({ start: t.start, end: t.start, replacement: `var ${className} = ` });
        let j = i + 2;
        while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '{')) j += 1;
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '{') {
          j = skipBalanced(j, '{', '}');
        }
        statements.push({ startIdx: stmtStart, endIdx: j });
        i = j;
        continue;
      }

      // Any other top-level statement (block, control flow, expression, etc.)
      let j = i;
      if (t.type === 'punct' && t.value === '{') {
        j = skipBalanced(j, '{', '}');
      } else {
        let brace = 0;
        let paren = 0;
        let bracket = 0;
        while (j < tokens.length) {
          const cur = tokens[j];
          if (brace === 0 && paren === 0 && bracket === 0) {
            if (cur.type === 'punct' && cur.value === ';') {
              j += 1;
              break;
            }
            if (j > stmtStart && cur.newlineBefore) {
              const prev = tokens[j - 1];
              const prevContinues =
                (prev.type === 'punct' && CONTINUATION_PREV_PUNCT.has(prev.value)) ||
                (prev.type === 'ident' && CONTINUATION_PREV_KEYWORDS.has(prev.value));
              const nextContinues =
                (cur.type === 'punct' && CONTINUATION_NEXT_PUNCT.has(cur.value)) ||
                (cur.type === 'ident' && CONTINUATION_NEXT_KEYWORDS.has(cur.value));
              if (!prevContinues && !nextContinues) break;
            }
          }
          if (cur.type === 'punct') {
            if (cur.value === '{') brace += 1;
            else if (cur.value === '}') {
              brace = Math.max(0, brace - 1);
              if (brace === 0 && paren === 0 && bracket === 0) {
                const next = tokens[j + 1];
                const isContinuationClause =
                  next &&
                  next.type === 'ident' &&
                  (next.value === 'else' || next.value === 'catch' || next.value === 'finally' || next.value === 'while');
                const isExprFollowing =
                  next &&
                  next.type === 'punct' &&
                  (next.value === '.' || next.value === '?.' || next.value === '(' || next.value === '[' || next.value === ';');
                if (!isContinuationClause && !isExprFollowing) {
                  j += 1;
                  break;
                }
              }
            } else if (cur.value === '(') paren += 1;
            else if (cur.value === ')') paren = Math.max(0, paren - 1);
            else if (cur.value === '[') bracket += 1;
            else if (cur.value === ']') bracket = Math.max(0, bracket - 1);
          }
          j += 1;
        }
      }
      statements.push({ startIdx: stmtStart, endIdx: j });
      i = j;
    }

    return { tokens, edits, varNames, fnNames, statements };
  };

  const applyEdits = (src, edits) => {
    if (edits.length === 0) return src;
    const sorted = [...edits].sort((a, b) => b.start - a.start);
    let out = src;
    for (const edit of sorted) {
      out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
    }
    return out;
  };

  const wrapWithPersistence = (body, varNames, fnNames) => {
    if (varNames.length === 0 && fnNames.length === 0) {
      return `(async () => {\n${body}\n})()`;
    }
    const initLines = varNames.map(
      (name) =>
        `var ${name} = Object.prototype.hasOwnProperty.call(globalThis, ${JSON.stringify(name)}) ? globalThis[${JSON.stringify(name)}] : undefined;`
    );
    const persistLines = [
      ...varNames.map(
        (name) =>
          `if (!__durango_repl_err || ${name} !== undefined) { try { globalThis[${JSON.stringify(name)}] = ${name}; } catch {} }`
      ),
      ...fnNames.map(
        (name) =>
          `try { globalThis[${JSON.stringify(name)}] = ${name}; } catch {}`
      ),
    ];
    return [
      '(async () => {',
      ...initLines,
      'var __durango_repl_err = false;',
      'try {',
      body,
      '} catch (__durango_repl_e) {',
      '__durango_repl_err = true;',
      'throw __durango_repl_e;',
      '} finally {',
      ...persistLines,
      '}',
      '})()',
    ].join('\n');
  };

  const compileScript = (code) => {
    const trimmed = String(code ?? '').trim();
    if (!trimmed) {
      return new vm.Script('(async () => undefined)()', { filename: 'browser_repl.js' });
    }

    // Fast path: single expression (no top-level declarations).
    try {
      return new vm.Script(`(async () => {\nreturn (\n${trimmed}\n);\n})()`, {
        filename: 'browser_repl.js',
      });
    } catch {
      // Fall through to statement + persistent-binding compilation.
    }

    const { tokens, edits, varNames, fnNames, statements } = analyzeTopLevel(trimmed);

    // If the final top-level statement looks like a bare expression, try
    // auto-returning it so multi-line REPL snippets don't need explicit `return`.
    if (statements.length > 0) {
      const last = statements[statements.length - 1];
      const firstTok = tokens[last.startIdx];
      const lastTok = tokens[last.endIdx - 1];
      const isAsyncFn =
        firstTok &&
        firstTok.type === 'ident' &&
        firstTok.value === 'async' &&
        last.startIdx + 1 < last.endIdx &&
        tokens[last.startIdx + 1].type === 'ident' &&
        tokens[last.startIdx + 1].value === 'function';
      const canAutoReturn =
        firstTok &&
        lastTok &&
        !isAsyncFn &&
        !(firstTok.type === 'ident' && STATEMENT_START_KEYWORDS.has(firstTok.value)) &&
        !(firstTok.type === 'punct' && (firstTok.value === '{' || firstTok.value === ';'));

      if (canAutoReturn) {
        const exprEnd =
          lastTok.type === 'punct' && lastTok.value === ';' ? lastTok.start : lastTok.end;
        const autoEdits = [
          ...edits,
          { start: firstTok.start, end: firstTok.start, replacement: 'return (\n' },
          { start: exprEnd, end: lastTok.end, replacement: '\n);' },
        ];
        const candidateBody = applyEdits(trimmed, autoEdits);
        const candidateWrapped = wrapWithPersistence(candidateBody, varNames, fnNames);
        try {
          return new vm.Script(candidateWrapped, { filename: 'browser_repl.js' });
        } catch {
          // Fall back to non-auto-returned body below.
        }
      }
    }

    const body = applyEdits(trimmed, edits);
    const wrapped = wrapWithPersistence(body, varNames, fnNames);
    return new vm.Script(wrapped, { filename: 'browser_repl.js' });
  };

  const DOM_GLOBAL_REF_ERROR_RE =
    /^(?:ReferenceError:\s*)?(document|window|navigator|location|localStorage|sessionStorage) is not defined\b/;
  const NAMED_JS_ERROR_TYPES = new Set([
    'ReferenceError',
    'TypeError',
    'SyntaxError',
    'RangeError',
    'URIError',
    'EvalError',
  ]);

  const formatWorkerError = (error) => {
    const rawName = error && typeof error.name === 'string' ? error.name.trim() : '';
    const rawMsg =
      error && typeof error.message === 'string' && error.message
        ? error.message
        : String(error ?? 'browser_repl failed.');
    const strippedMsg = rawMsg.replace(/^ReferenceError:\s*/, '');
    if ((rawName === 'ReferenceError' || !rawName) && DOM_GLOBAL_REF_ERROR_RE.test(rawMsg)) {
      return `ReferenceError: ${strippedMsg} (browser_repl runs in an isolated sandbox outside the page DOM — wrap DOM/window access in \`await page.evaluate(() => ...)\`.)`;
    }
    if (rawName && NAMED_JS_ERROR_TYPES.has(rawName) && !rawMsg.startsWith(`${rawName}:`)) {
      return `${rawName}: ${rawMsg}`;
    }
    return rawMsg;
  };

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'rpc-result') {
      const entry = pendingRpcs.get(msg.rpcId);
      if (!entry) return;
      pendingRpcs.delete(msg.rpcId);
      entry.settle(msg.ok === true, msg.ok === true ? msg.valueJson : msg.error, msg.errorCode);
      return;
    }

    if (msg.type === 'tabs-closed') {
      vmControls.clearActiveTabIf(msg.tabIds);
      return;
    }

    if (msg.type === 'run') {
      const callId = String(msg.callId || '');
      const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0 ? msg.timeoutMs : 30000;
      if (typeof msg.tab === 'string' && msg.tab.trim()) {
        vmControls.setActiveTab(msg.tab.trim());
      }
      activeCallId = callId;
      try {
        const script = compileScript(msg.code);
        const promise = script.runInContext(context, { timeout: timeoutMs });
        const rawValue = await Promise.resolve(promise);
        const serialized = vmControls.serializeResult(rawValue);
        vmControls.clearTimers();
        clearAllHostTimers();
        rejectPendingForCall(callId, 'browser_repl invocation ended.');
        if (activeCallId === callId) activeCallId = null;
        sendMessage({
          type: 'result',
          callId,
          ok: true,
          hasValue: Boolean(serialized.hasValue),
          valueJson: serialized.valueJson || '',
          activeTab: vmControls.getActiveTab(),
        });
      } catch (error) {
        vmControls.clearTimers();
        clearAllHostTimers();
        rejectPendingForCall(callId, 'browser_repl invocation ended.');
        if (activeCallId === callId) activeCallId = null;
        sendMessage({
          type: 'result',
          callId,
          ok: false,
          error: formatWorkerError(error),
          errorName: error && typeof error.name === 'string' ? error.name : undefined,
          errorCode: error && error.code ? String(error.code) : undefined,
          activeTab: vmControls.getActiveTab(),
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

const getWorkerSource = () => `'use strict';\n(${runBrowserReplWorker.toString()})(require);\n`;

if (typeof module === 'object' && module.exports) {
  module.exports = {
    runBrowserReplWorker,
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
  runBrowserReplWorker(require);
}
