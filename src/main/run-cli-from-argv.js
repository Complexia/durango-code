// Direct Electron launches (including `electron .` in development) still
// need CLI routing. main.js loads this after pinning userData and before
// taking the single-instance lock or starting any windows or helpers.
import { app } from 'electron';
import path from 'node:path';
import { devUserDataPath } from './app-identity.js';
import { cliArgsFromArgv } from './cli-argv.js';
import { runBundledCliInForeground } from './bundled-cli.js';

const cliArgs = cliArgsFromArgv(process.argv, { defaultApp: Boolean(process.defaultApp) });
if (cliArgs) {
  // A dev build writes its launchers into its own profile, as main.js does
  // for dev runs, never over the installed app's (which would then run this
  // checkout's CLI).
  if (!app.isPackaged) {
    app.setPath(
      'userData',
      process.env.ORION_DEV_USER_DATA
        ? path.resolve(process.env.ORION_DEV_USER_DATA)
        : devUserDataPath(app.getPath('userData'))
    );
  }
  process.exit(runBundledCliInForeground(cliArgs));
}
