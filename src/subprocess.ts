/**
 * One bounded subprocess call: no shell, stdin closed, stderr discarded, and
 * an answer (stdout or a rejection) by `timeoutMs` or when `signal` aborts,
 * whichever is first. The promise settles on the child's own exit, not on
 * its pipes closing, so a grandchild holding stdout open cannot hold it up.
 */
import { spawn } from 'node:child_process';

export interface CaptureOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Stdout beyond this many bytes is an error. Default 1 MiB. */
  maxBytes?: number;
}

/** Thrown for every failure; the message names only the program and why (never its output). */
export class SubprocessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubprocessError';
  }
}

export function capture(bin: string, args: readonly string[], opts: CaptureOptions): Promise<string> {
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) {
      reject(new SubprocessError(`${bin}: aborted`));
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      reject(new SubprocessError(`${bin}: could not start`));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = (err: SubprocessError | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) {
        child.stdout?.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        reject(err);
      } else resolvePromise(Buffer.concat(chunks).toString('utf8'));
    };
    const onAbort = (): void => finish(new SubprocessError(`${bin}: aborted`));
    const timer = setTimeout(() => finish(new SubprocessError(`${bin}: timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs);
    timer.unref?.();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (b: Buffer) => {
      bytes += b.length;
      if (bytes > maxBytes) finish(new SubprocessError(`${bin}: too much output`));
      else chunks.push(b);
    });
    child.on('error', () => finish(new SubprocessError(`${bin}: could not start`)));
    // `exit` fires when the process ends; give stdout a moment to deliver what it already wrote.
    child.on('exit', (code, sig) => {
      const settle = (): void =>
        finish(code === 0 ? null : new SubprocessError(`${bin}: exited with ${code !== null ? `code ${code}` : `signal ${sig}`}`));
      if (!child.stdout || child.stdout.readableEnded) settle();
      else {
        child.stdout.once('end', settle);
        setTimeout(settle, 50).unref?.();
      }
    });
  });
}
