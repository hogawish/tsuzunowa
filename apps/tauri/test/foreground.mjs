// Notes when a window of this process, or of what it started, comes to the
// front of the desktop it is on.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const watchForeground = async () => {
  const taken = [];
  let changes = 0;
  let programs = [];
  const child = spawn(
    'powershell.exe',
    [
      ...['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
      join(import.meta.dirname, 'foreground.ps1'),
      String(process.pid),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true }
  );
  const exited = new Promise((done) => child.once('exit', done));
  await new Promise((ready, fail) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      const [kind, ...rest] = line.split(' ');
      if (kind === 'ready') ready();
      if (kind === 'programs') programs = rest;
      if (kind === 'changed') changes++;
      if (kind === 'taken') {
        taken.push(line);
        console.log('A window of the test came to the front:', line);
      }
    });
    exited.then((code) => fail(new Error(`Nobody watches: ${code}`)));
  });
  return {
    end: async () => {
      if (child.exitCode !== null)
        throw new Error('Nobody watched to the end.');
      child.stdin.end();
      await exited;
      return { taken, changes, programs };
    },
  };
};
