#!/usr/bin/env node
/**
 * The ci-brake process entry (package.json `bin`). It always runs `main()`
 * with the real process I/O, whatever path or wrapper loaded it, and exits
 * with its code once stdout and stderr have drained.
 */
import { EXIT } from '../codes.js';
import { readStdinCapped } from '../hooks/stdin.js';
import { main, type CliIO } from './main.js';

/** Exits with `code` once everything written to stdout and stderr has drained. */
function exitAfterDrain(code: number): void {
  let pending = 2;
  const done = (): void => {
    if (--pending === 0) process.exit(code);
  };
  process.stdout.write('', done);
  process.stderr.write('', done);
}

process.stdout.on('error', () => {}); // a closed pipe (| head) is not a crash
const io: CliIO = {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
  env: process.env,
  cwd: process.cwd(),
  stdin: () => readStdinCapped(process.stdin),
  isTTY: process.stdout.isTTY === true,
};
main(process.argv.slice(2), io).then(
  (code) => {
    process.exitCode = code;
    exitAfterDrain(code);
  },
  () => {
    process.exitCode = EXIT.internal;
    exitAfterDrain(EXIT.internal);
  },
);
