/**
 * Bounded reads of files named on the command line or in a hook. A FIFO, a
 * device or a directory is refused without blocking (the file is opened
 * non-blocking and checked with fstat before any read), and a file larger
 * than the cap is refused without reading past it.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** Largest facts file read: 64 MiB. Real facts files are a few hundred kilobytes. */
export const MAX_FACTS_BYTES = 64 * 1024 * 1024;

export class FileReadError extends Error {
  constructor(
    readonly reason: 'not_regular' | 'too_large',
    message: string,
  ) {
    super(message);
    this.name = 'FileReadError';
  }
}

/** The text of a regular file of at most `maxBytes` bytes. Other failures are the fs errors (ENOENT, EACCES). */
export async function readRegularFile(path: string, maxBytes = MAX_FACTS_BYTES): Promise<string> {
  // O_NONBLOCK: opening a FIFO with no writer must not hang. It has no effect on regular files.
  const fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new FileReadError('not_regular', 'not a regular file');
    if (st.size > maxBytes) throw new FileReadError('too_large', `larger than ${maxBytes} bytes`);
    // Read at most maxBytes + 1, in case the file grew after fstat.
    const buf = Buffer.alloc(Math.min(st.size, maxBytes) + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n === buf.length) {
        if (n > maxBytes) throw new FileReadError('too_large', `larger than ${maxBytes} bytes`);
        break;
      }
    }
    return buf.subarray(0, n).toString('utf8');
  } finally {
    await fh.close();
  }
}
