/**
 * Hook stdin, read with a hard size cap. A payload over the cap is refused
 * (the adapter denies it with hook.input_invalid) without buffering the rest.
 */

/** Largest hook payload read: 1 MiB. Real payloads are a few kilobytes. */
export const MAX_HOOK_STDIN_BYTES = 1024 * 1024;

export class StdinTooLarge extends Error {
  constructor() {
    super(`hook input is larger than ${MAX_HOOK_STDIN_BYTES} bytes`);
    this.name = 'StdinTooLarge';
  }
}

/** Reads all of `stream` as UTF-8; rejects with StdinTooLarge past `max` bytes and stops reading. */
export async function readStdinCapped(stream: NodeJS.ReadableStream = process.stdin, max = MAX_HOOK_STDIN_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    bytes += b.length;
    if (bytes > max) {
      (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      throw new StdinTooLarge();
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}
