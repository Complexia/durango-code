import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { formatWithOptions } from 'node:util';

// A small local record of what went wrong, so a crash or a failed save leaves
// something to look at: warnings and errors of the main process, errors of the
// app window, and every process that dies. It stays on this computer. Settings →
// About → Export writes a copy the user can read and decide to share.

const LOG_FILE = 'durango-code.log';
const PREVIOUS_LOG_FILE = 'durango-code.previous.log';
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_CHARS = 4_000;
const MAX_PENDING_CHARS = 256 * 1024;
const FLUSH_MS = 1_000;

const formatArgs = (args) =>
  args
    .map((value) => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
      return formatWithOptions({ depth: 2, breakLength: Infinity, maxStringLength: 500 }, '%O', value);
    })
    .join(' ');

/** Scheme and host of a page, never its path or query. */
export const originOnly = (url) => {
  try {
    const parsed = new URL(url);
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return '';
  }
};

/**
 * @param directory  folder for the log files
 * @param redact  (text) => text without secrets
 */
export const createDiagnosticsLog = ({
  directory,
  redact = (text) => text,
  maxBytes = MAX_LOG_BYTES,
  flushMs = FLUSH_MS,
  now = () => new Date(),
}) => {
  const file = path.join(directory, LOG_FILE);
  const previous = path.join(directory, PREVIOUS_LOG_FILE);
  let pending = '';
  let dropped = 0;
  let timer = null;
  let ready = false;
  let inFlightFlush = null;
  let inFlightText = '';
  let syncFlushGeneration = 0;

  const takePending = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!pending) return '';
    const text = dropped ? `${pending}(${dropped} more entries dropped)\n` : pending;
    pending = '';
    dropped = 0;
    return text;
  };

  // Synchronous flush reserved for `process.on('exit')` (where async I/O
  // cannot complete) and explicit synchronous callers. Includes any
  // `inFlightText` whose async write has not yet completed so shutdown never
  // drops entries in flight.
  const flush = () => {
    const text = `${inFlightText}${takePending()}`;
    if (!text) return;
    inFlightText = '';
    syncFlushGeneration += 1;
    try {
      if (!ready) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        ready = true;
      }
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {}
      if (size > 0 && size + text.length > maxBytes) renameSync(file, previous);
      appendFileSync(file, text, { mode: 0o600 });
    } catch {
      // A full or read-only disk must not turn logging into another failure.
    }
  };

  // Async flush used by the periodic timer and `read()`. An in-flight guard
  // coalesces overlapping flushes and drains entries that arrive while a
  // write is in progress so nothing stalls the main event loop.
  const flushAsync = () => {
    if (inFlightFlush) return inFlightFlush;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!pending) return Promise.resolve();
    const run = (async () => {
      while (pending) {
        const text = takePending();
        if (!text) break;
        const gen = syncFlushGeneration;
        inFlightText = text;
        try {
          if (!ready) {
            await fs.mkdir(directory, { recursive: true, mode: 0o700 });
            ready = true;
          }
          if (syncFlushGeneration !== gen) continue;
          let size = 0;
          try {
            size = (await fs.stat(file)).size;
          } catch {}
          if (syncFlushGeneration !== gen) continue;
          if (size > 0 && size + text.length > maxBytes) {
            await fs.rename(file, previous).catch((error) => {
              if (error?.code !== 'ENOENT') throw error;
            });
          }
          if (syncFlushGeneration !== gen) continue;
          await fs.appendFile(file, text, { mode: 0o600 });
        } catch {
          // A full or read-only disk must not turn logging into another failure.
        } finally {
          if (syncFlushGeneration === gen) inFlightText = '';
        }
      }
    })().finally(() => {
      if (inFlightFlush === run) inFlightFlush = null;
      if (pending && !timer) {
        timer = setTimeout(() => void flushAsync(), flushMs);
        timer.unref?.();
      }
    });
    inFlightFlush = run;
    return run;
  };

  const write = (level, ...args) => {
    let text;
    try {
      text = redact(formatArgs(args));
    } catch {
      return;
    }
    if (text.length > MAX_ENTRY_CHARS) text = `${text.slice(0, MAX_ENTRY_CHARS)}… (${text.length} characters)`;
    if (pending.length > MAX_PENDING_CHARS) {
      dropped += 1;
      return;
    }
    pending += `${now().toISOString()} ${level} ${text}\n`;
    if (!timer && !inFlightFlush) {
      timer = setTimeout(() => void flushAsync(), flushMs);
      timer.unref?.();
    }
  };

  const read = async () => {
    while (pending || inFlightFlush) {
      await flushAsync();
    }
    const parts = await Promise.all([previous, file].map((name) => fs.readFile(name, 'utf8').catch(() => '')));
    return parts.join('');
  };

  return { write, flush, flushAsync, read };
};

/** Also records what `target` (console) prints as warnings and errors. */
export const recordConsole = (log, target = console) => {
  for (const [method, level] of [['warn', 'WARN'], ['error', 'ERROR']]) {
    const print = target[method];
    target[method] = (...args) => {
      log.write(level, ...args);
      return print.apply(target, args);
    };
  }
};

/** Records every renderer, GPU or helper process that ends abnormally. */
export const recordProcessFailures = (log, app) => {
  app.on('render-process-gone', (_event, contents, details) => {
    if (details?.reason === 'clean-exit') return;
    let page = '';
    try {
      page = `${contents.getType()} ${originOnly(contents.getURL())}`.trim();
    } catch {}
    log.write('CRASH', `page process gone: ${details?.reason}, exit code ${details?.exitCode}${page ? ` (${page})` : ''}`);
  });
  app.on('child-process-gone', (_event, details) => {
    if (details?.reason === 'clean-exit') return;
    const name = details?.name || details?.serviceName;
    log.write('CRASH', `${details?.type} process gone: ${details?.reason}, exit code ${details?.exitCode}${name ? ` (${name})` : ''}`);
  });
};

/** Records the errors `contents` (the app window) prints to its console. */
export const recordPageErrors = (log, contents) => {
  contents.on('console-message', (event) => {
    if (event.level === 'error') log.write('WINDOW', event.message);
  });
};

/** The text the user exports: versions, processes and the log, without their home folder's name. */
export const diagnosticsReport = async ({ log, app, versions = process.versions, home = os.homedir() }) => {
  const processes = app
    .getAppMetrics()
    .map(
      (metric) =>
        `  ${metric.name || metric.serviceName || metric.type}: ${Math.round((metric.memory?.workingSetSize ?? 0) / 1024)} MB, ${(metric.cpu?.percentCPUUsage ?? 0).toFixed(1)}% CPU`
    );
  const text = [
    `Durango Code ${app.getVersion()}`,
    `Exported ${new Date().toISOString()}`,
    `System: ${os.platform()} ${os.release()} ${os.arch()}, ${Math.round(os.totalmem() / 1024 ** 3)} GB memory`,
    `Electron ${versions.electron}, Chromium ${versions.chrome}, Node ${versions.node}`,
    `Running for ${Math.round(process.uptime() / 60)} minutes`,
    'Processes:',
    ...processes,
    '',
    'Log:',
    (await log.read()) || '(empty)',
  ].join('\n');
  return home ? text.replaceAll(home, '~') : text;
};
