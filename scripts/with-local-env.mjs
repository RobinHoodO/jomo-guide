import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';

const [flag, envFile, separator, command, ...args] = process.argv.slice(2);
if (flag !== '--local-env-file' || !envFile || separator !== '--' || !command) {
  console.error('Usage: with-local-env.mjs --local-env-file FILE -- COMMAND [ARGS...]');
  process.exit(1);
}

// A clean hosted checkout uses platform-injected variables. A local address
// file must be resolved; never silently pass its op:// strings to the build.
const local = existsSync(envFile);
const grouped = process.platform !== 'win32';
const child = spawn(local ? 'oprun' : command,
  local ? ['--env-file', envFile, '--', command, ...args] : args,
  { stdio: 'inherit', detached: grouped });
child.on('error', () => {
  console.error('Could not start command. Install dependencies and ensure oprun is on PATH when a local env file exists.');
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    // npm and shell chains introduce grandchildren; stop the whole command.
    try {
      if (grouped && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  });
}
child.on('exit', (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else process.exitCode = code ?? 1;
});
