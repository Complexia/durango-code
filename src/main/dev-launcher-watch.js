// Quits a development build once the Forge run that launched it is gone. Forge
// forwards stop signals to Electron only when it runs in a terminal, so stopping
// a background run would otherwise leave the old build and its helpers behind.

const CHECK_INTERVAL_MS = 1000;
// A normal quit flushes state and ends agents first. Past this, exit anyway.
const FORCE_EXIT_MS = 10_000;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM';
  }
};

/**
 * `pids` is the comma-separated list forge.config.js puts in
 * ORION_DEV_LAUNCHER_PIDS. Packaged apps and builds started without Forge are
 * not watched.
 */
export const quitWithDevLauncher = ({
  app,
  pids = process.env.ORION_DEV_LAUNCHER_PIDS,
  alive = isAlive,
  checkIntervalMs = CHECK_INTERVAL_MS,
  forceExitMs = FORCE_EXIT_MS,
}) => {
  const launchers = String(pids ?? '').split(',').map(Number).filter((pid) => Number.isInteger(pid) && pid > 1);
  if (app.isPackaged || launchers.length === 0) return;
  const timer = setInterval(() => {
    if (launchers.every(alive)) return;
    clearInterval(timer);
    setTimeout(() => app.exit(0), forceExitMs);
    app.quit();
  }, checkIntervalMs);
};
