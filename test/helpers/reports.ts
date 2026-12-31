/** Synthetic reports for adapter tests: only the fields the adapter reads matter. */
import type { Decision, Finding, Intent, Report } from '../../src/types.js';

export function makeReport(intent: Intent, decision: Decision, reasons: Finding[] = []): Report {
  return {
    schemaVersion: 1,
    tool: { name: 'ci-brake', version: '0.1.0' },
    decision,
    exitCode: decision === 'proceed' ? 0 : decision === 'wait' ? 10 : 20,
    intent,
    decidedAt: '2026-12-31T10:00:00.000Z',
    expiresAt: '2026-12-31T10:05:00.000Z',
    reasons,
    overridden: [],
    notices: [],
    rules: {
      accounting: 'applied',
      budget: 'applied',
      runaway: 'applied',
      failures: 'applied',
      health: 'applied',
      concurrency: 'applied',
      estimate: 'applied',
    },
    usage: null,
    health: null,
    failures: null,
    concurrency: null,
    estimate: {
      unit: 'minutes',
      suppliedMinutes: null,
      configuredMinutes: 10,
      usedMinutes: 10,
      amount: 10,
      inFlightMinutes: null,
      inFlightAmount: null,
    },
    exceptions: [],
    config: null,
    facts: { collectedAt: '2026-12-31T09:59:00.000Z', ageSeconds: 60, sha256: null },
  };
}

export function finding(code: Finding['code'], severity: Finding['severity'], message: string): Finding {
  return { code, severity, message };
}
