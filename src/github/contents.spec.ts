import { describe, expect, it } from 'vitest';
import { FakeTransport, REPO, SHA } from '../../test/fixtures/github/fake.js';
import { readDefaultBranchFile } from './contents.js';

const R = `/repos/${REPO}`;
const text = '{\n  "version": 1\n}\n';
// GitHub wraps base64 content at 60 characters.
const b64 = Buffer.from(text).toString('base64').replace(/(.{8})/g, '$1\n');

function base() {
  return new FakeTransport().json(R, { default_branch: 'main' }).json(`${R}/git/ref/heads/main`, { object: { sha: SHA } });
}

describe('readDefaultBranchFile', () => {
  it('reads the file at the default branch tip SHA and decodes base64', async () => {
    const t = base().json(`${R}/contents/.github/ci-brake.json?ref=${SHA}`, { type: 'file', encoding: 'base64', content: b64 });
    expect(await readDefaultBranchFile(t, REPO, '.github/ci-brake.json')).toEqual({
      text,
      branch: 'main',
      sha: SHA,
      path: '.github/ci-brake.json',
    });
  });

  it('a missing file says so, naming the branch', async () => {
    const t = base().status(`${R}/contents/.github/ci-brake.json?ref=${SHA}`, 404);
    await expect(readDefaultBranchFile(t, REPO, '.github/ci-brake.json')).rejects.toMatchObject({
      kind: 'not_found',
      status: 404,
      message: expect.stringContaining('.github/ci-brake.json was not found on main of example-org/example-app'),
    });
  });

  it('a missing repository is not_found', async () => {
    const t = new FakeTransport().status(R, 404);
    await expect(readDefaultBranchFile(t, REPO, 'x.json')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('a directory or a non-base64 body is rejected', async () => {
    const dir = base().json(`${R}/contents/x?ref=${SHA}`, [{ type: 'file' }]);
    await expect(readDefaultBranchFile(dir, REPO, 'x')).rejects.toThrow('is not a file');
    const big = base().json(`${R}/contents/x?ref=${SHA}`, { type: 'file', encoding: 'none', content: '' });
    await expect(readDefaultBranchFile(big, REPO, 'x')).rejects.toThrow('could not be read as text');
  });
});
