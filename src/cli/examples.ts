/**
 * Example markers: values that only the shipped examples use. A policy that
 * still carries one was copied from an example and not finished, so `init
 * --example` and `validate` warn about each (the policy stays valid: the
 * owner may really be called example-org).
 */

const EXAMPLE_OWNER = /^example-/i;
const EXAMPLE_APPROVER = 'example-owner';

/** One warning per example value still in `config` (a parsed policy, possibly invalid). */
export function exampleMarkers(config: unknown): string[] {
  const out: string[] = [];
  if (!config || typeof config !== 'object') return out;
  const c = config as {
    github?: { repository?: unknown };
    exceptions?: unknown;
    failures?: { ignore?: unknown };
  };
  const repository = c.github?.repository;
  if (typeof repository === 'string' && EXAMPLE_OWNER.test(repository)) {
    out.push(`github.repository is "${repository}", the example's name: set your own repository`);
  }
  const approvals: Array<[string, unknown]> = [
    ...(Array.isArray(c.exceptions) ? c.exceptions.map((e, i) => [`exceptions[${i}]`, e] as [string, unknown]) : []),
    ...(Array.isArray(c.failures?.ignore) ? c.failures.ignore.map((e, i) => [`failures.ignore[${i}]`, e] as [string, unknown]) : []),
  ];
  for (const [path, entry] of approvals) {
    if (!entry || typeof entry !== 'object') continue;
    const { approvedBy, reason } = entry as { approvedBy?: unknown; reason?: unknown };
    if (approvedBy === EXAMPLE_APPROVER) out.push(`${path}.approvedBy is "${EXAMPLE_APPROVER}", the example's approver: an owner must approve it, or remove it`);
    else if (typeof reason === 'string' && reason.includes('Example')) out.push(`${path}.reason says it is an example: an owner must approve it, or remove it`);
  }
  return out;
}
