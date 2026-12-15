const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Signing is mandatory for deploy, but plain Forge builds can run offline.
function windowsPublisher(env = process.env) {
  const subject = env.WINDOWS_PUBLISHER;
  if (!subject || !/(?:^|, )CN=./.test(subject) || /[\r\n]/.test(subject)) {
    throw new Error('Set WINDOWS_PUBLISHER to the signing certificate subject (including CN=).');
  }
  return subject;
}

function checkWindowsExecutable(file, sign = false) {
  windowsPublisher();
  execFileSync('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'windows-signing.ps1'),
    '-FilePath', path.resolve(file), ...(sign ? ['-Sign'] : []),
  ], { stdio: 'inherit' });
}

module.exports = { windowsPublisher, checkWindowsExecutable };
