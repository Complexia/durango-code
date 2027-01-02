// This entire function runs in a detached Node process. Keep dependencies
// explicit so both the desktop and the standalone CLI can embed it intact.
export async function runSupervisor(fs, path, childProcess, validPath, limits) {
  const startedAt = Number(process.argv[1]);
  const windows = process.platform === 'win32';
  const save = (state) => {
    fs.writeFileSync('state.next', JSON.stringify({ startedAt, ...state }), { flag: 'wx', mode: 0o600 });
    fs.renameSync('state.next', 'state.json');
  };
  const write = (fd, data) => {
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(fd, data, offset, data.length - offset);
      if (!written) throw new Error('Could not save Fleet job data.');
      offset += written;
    }
  };
  let log;
  let logged = 0;
  let stopped;
  let deadline;
  let active;
  let exitCode = null;
  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    // Only this process ever signals its live child. Persisted PIDs aren't
    // kill handles. One hard stop also reaches grandchildren ignoring TERM.
    if (!active?.pid || active.exitCode !== null || active.signalCode !== null) return;
    try {
      if (windows) {
        const kill = childProcess.spawnSync('taskkill', ['/PID', String(active.pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true, timeout: 5_000,
        });
        if (kill.status !== 0) active.kill('SIGKILL');
      } else {
        process.kill(-active.pid, 'SIGKILL');
      }
    } catch {
      active.kill('SIGKILL');
    }
  };
  const check = () => {
    if (fs.existsSync('cancel')) stop('cancelled');
    else if (Date.now() >= deadline) stop('timed_out');
    if (stopped) throw new Error(stopped);
  };
  const append = (chunk) => {
    if (logged > limits.logBytes) return;
    try {
      const kept = chunk.subarray(0, limits.logBytes - logged);
      write(log, kept);
      logged += chunk.length;
      if (logged > limits.logBytes) write(log, Buffer.from('\n[Fleet log truncated]\n'));
    } catch {
      stop('failed');
    }
  };

  const run = async ({ argv, command, env }, cwd, shell) => {
    check();
    const child = childProcess.spawn(argv ? argv[0] : command, argv ? argv.slice(1) : [], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: !windows, windowsHide: true,
      shell: argv ? false : shell,
      env: { ...process.env, PWD: cwd, ...env, DURANGO_FLEET_WORKER: '1' },
    });
    active = child;
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const remaining = deadline - Date.now();
    const timer = remaining <= 2 ** 31 - 1 ? setTimeout(() => stop('timed_out'), Math.max(1, remaining)) : undefined;
    const poll = setInterval(() => {
      if (fs.existsSync('cancel')) stop('cancelled');
      else if (Date.now() >= deadline) stop('timed_out');
    }, 150);
    try {
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          // Background children must not retain the pipes or keep changing
          // declared outputs once the foreground command finishes.
          if (!windows && !stopped) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch {}
          }
          const drain = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          }, 500);
          drain.unref();
        });
        child.once('close', resolve);
      });
    } finally {
      clearInterval(poll);
      clearTimeout(timer);
      active = null;
    }
    exitCode = child.exitCode;
    check();
    if (child.signalCode) throw new Error('Command terminated by ' + child.signalCode);
  };

  // Copy named regular files to flat private storage. Never use a caller's
  // output path to address stored bytes, either here or when reading later.
  const copied = [];
  const collect = (cwd, paths) => {
    if (!paths.length) return [];
    const outputs = [];
    const seen = new Map();
    let bytes = 0;
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const visit = (relative) => {
      check();
      if (!validPath(relative)) throw new Error('Invalid output path: ' + relative);
      const key = relative.normalize('NFC').toLowerCase();
      if (seen.get(key) === relative) return;
      if (seen.has(key)) throw new Error('Conflicting output names: ' + relative);
      if (seen.size >= limits.entries) throw new Error('Too many output files or directories.');
      seen.set(key, relative);
      let source = cwd;
      let stat;
      for (const segment of relative.split('/')) {
        source = path.join(source, segment);
        stat = fs.lstatSync(source);
        if (stat.isSymbolicLink()) throw new Error('Output contains a symbolic link: ' + relative);
      }
      if (fs.realpathSync.native(source) !== source) throw new Error('Unexpected output location: ' + relative);
      if (stat.isDirectory()) {
        const dir = fs.opendirSync(source);
        try {
          let entry;
          while ((entry = dir.readSync())) visit(relative + '/' + entry.name);
        } finally {
          dir.closeSync();
        }
        return;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular output file: ' + relative);
      if (bytes + stat.size > limits.outputBytes) throw new Error('Fleet output size limit exceeded.');
      const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const actual = fs.fstatSync(input);
        if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino ||
            actual.size !== stat.size || fs.realpathSync.native(source) !== source) {
          throw new Error('Output changed during collection: ' + relative);
        }
        const file = 'output-' + outputs.length;
        const output = fs.openSync(file, 'wx', 0o600);
        copied.push(file);
        try {
          for (let left = stat.size; left > 0;) {
            check();
            const count = fs.readSync(input, buffer, 0, Math.min(left, buffer.length));
            if (!count) throw new Error('Output was truncated: ' + relative);
            write(output, buffer.subarray(0, count));
            left -= count;
          }
          const latest = fs.fstatSync(input);
          if (latest.size !== stat.size || latest.mtimeMs !== stat.mtimeMs) {
            throw new Error('Output changed during collection: ' + relative);
          }
        } finally {
          fs.closeSync(output);
        }
      } finally {
        fs.closeSync(input);
      }
      bytes += stat.size;
      outputs.push({ path: relative, size: stat.size });
    };
    for (const relative of paths) visit(relative);
    return outputs;
  };

  let result;
  try {
    // No command, credentials or arguments in the supervisor's command line
    // or persistent state. The launch pipe closes before the job begins.
    let request = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) request += chunk;
    let spec;
    try { spec = JSON.parse(request); } catch { throw new Error('Incomplete Fleet launch request.'); }
    if (Date.now() > startedAt + limits.startupGrace) throw new Error('Fleet launch expired.');
    deadline = startedAt + spec.timeoutMs;
    delete process.env.ELECTRON_RUN_AS_NODE;
    log = fs.openSync('log', 'wx', 0o600);
    save({ status: 'running', pid: process.pid, deadline });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop('cancelled'));
    if (spec.prepare) {
      await run(spec.prepare, spec.cwd);
      if (exitCode !== 0) throw new Error('Job preparation failed.');
      exitCode = null;
    }
    await run(spec, spec.cwd, spec.shell);
    if (exitCode === 0) {
      const outputs = collect(spec.cwd, spec.outputs);
      check();
      result = { status: 'succeeded', outputs };
    } else {
      result = { status: 'failed' };
    }
  } catch (error) {
    // Partial artifacts never enter a manifest, and must not occupy the
    // worker's disk until the normal retention period expires.
    for (const file of copied) {
      try { fs.unlinkSync(file); } catch {}
    }
    result = { status: stopped ?? 'failed' };
    if (result.status === 'failed') result.error = stopped ? 'Could not write job log.' : String(error.message).slice(0, 1024);
  } finally {
    if (log !== undefined) fs.closeSync(log);
  }
  save({ ...result, exitCode, finishedAt: Date.now() });
}
