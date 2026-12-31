// Notes when a window of this process, or of what it started, comes to the
// front of the desktop it is on.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const watchForeground = async () => {
  const taken = [];
  let changes = 0;
  let programs;
  let tellEnd;
  const told = new Promise((done) => (tellEnd = done));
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
      if (kind === 'programs') {
        programs = rest;
        tellEnd();
      }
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
      // It has nothing left to do then, but does not always exit by itself.
      await Promise.race([told, exited]);
      child.kill();
      if (!programs) throw new Error('Nobody watched to the end.');
      return { taken, changes, programs };
    },
  };
};
