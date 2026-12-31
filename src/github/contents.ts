/** Reads the policy file from the default branch. */
import type { Transport } from '../types.js';
import { readBranchSha, readDefaultBranch } from './collect.js';
import { GitHubFailure, encodeSegments, getOk, repoPath } from './http.js';

export interface RemoteFile {
  text: string;
  branch: string;
  sha: string;
  path: string;
}

/**
 * Reads `path` from the tip of the repository's default branch, pinned to the
 * commit SHA so the branch cannot move between the lookup and the read.
 * Throws a {@link GitHubFailure} (safe message, `kind`, `status`) on failure.
 */
export async function readDefaultBranchFile(transport: Transport, repository: string, path: string): Promise<RemoteFile> {
  const branch = await readDefaultBranch(transport, repository);
  const sha = await readBranchSha(transport, repository, branch);
  const clean = path.replace(/^\/+/, '');
  const what = `reading ${clean} from ${repository} at ${branch} (${sha.slice(0, 12)})`;
  let res;
  try {
    res = await getOk(transport, `${repoPath(repository)}/contents/${encodeSegments(clean)}?ref=${sha}`, what);
  } catch (e) {
    if (e instanceof GitHubFailure && e.kind === 'not_found') {
      throw new GitHubFailure(
        'not_found',
        `${clean} was not found on ${branch} of ${repository} (or the token may not read it). Commit the policy file to the default branch, or pass a local file.`,
        404,
      );
    }
    throw e;
  }
  const body = res.body as { type?: unknown; encoding?: unknown; content?: unknown } | null;
  if (!body || Array.isArray(body) || body.type !== 'file') {
    throw new GitHubFailure('invalid_response', `${clean} in ${repository} is not a file.`);
  }
  if (body.encoding !== 'base64' || typeof body.content !== 'string') {
    throw new GitHubFailure('invalid_response', `${clean} in ${repository} could not be read as text (too large, or not base64).`);
  }
  const text = Buffer.from(body.content.replace(/\s+/g, ''), 'base64').toString('utf8');
  return { text, branch, sha, path: clean };
}
