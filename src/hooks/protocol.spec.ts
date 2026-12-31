import { describe, expect, it } from 'vitest';

import { capBytes, formatErrorReason, oneLine } from './protocol.js';

describe('capBytes', () => {
  const MARK = '\n…(truncated)';

  it('returns short strings unchanged', () => {
    expect(capBytes('abc', 100)).toBe('abc');
  });

  it('never splits a surrogate pair or a UTF-8 sequence, and stays within the cap', () => {
    for (const unit of ['😀', 'é', '中', 'a😀']) {
      const s = unit.repeat(200);
      for (let max = Buffer.byteLength(MARK, 'utf8'); max < 80; max++) {
        const out = capBytes(s, max);
        expect(Buffer.byteLength(out, 'utf8'), `${unit} ${max}`).toBeLessThanOrEqual(max);
        expect(out.endsWith(MARK)).toBe(true);
        const body = out.slice(0, -MARK.length);
        expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(body), `${unit} ${max}`).toBe(false);
        expect(Buffer.from(body, 'utf8').toString('utf8')).toBe(body);
        expect(s.startsWith(body)).toBe(true);
      }
    }
  });
});

describe('oneLine (deny reasons)', () => {
  it('strips C0, C1, bidi and zero-width characters and collapses whitespace', () => {
    const evil = 'ok\u001b[2J\u0007 \u009b31m\u202eevil\u202c\u2066x\u2069\u200b\ufeff\r\nnext\tline';
    expect(oneLine(evil)).toBe('ok[2J 31mevilx next line');
  });

  it('a formatted reason carries no control characters from the message', () => {
    const r = formatErrorReason('merge', 'facts.invalid', 'bad\u001b]0;title\u0007 file\u202e');
    expect(r).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });
});

describe('oneLine: invisible characters', () => {
  it('removes soft hyphens, Arabic letter marks, interlinear annotations and Unicode tag characters', () => {
    const tags = String.fromCodePoint(0xe0041, 0xe0042, 0xe007f);
    expect(oneLine(`a\u00adb\u061cc\u180ed\ufff9e\ufffbf${tags}g`)).toBe('abcdefg');
  });
});
