import { describe, expect, it } from 'vitest';
import { job, run } from '../../test/fixtures/github/fake.js';
import { billableJobMinutes, parseJob, parseRun } from './model.js';

describe('parseRun and parseJob timestamps', () => {
  it('reject a timestamp whose date does not exist instead of rolling it over', () => {
    expect(() => parseRun(run({ created_at: '2026-02-30T10:00:00Z' }), 'x')).toThrow(/created_at/);
    expect(() => parseJob(job({ started_at: '2026-02-29T10:00:00Z' }), 'x')).toThrow(/started_at/);
    expect(() => parseJob(job({ completed_at: '2026-04-31T10:00:00Z' }), 'x')).toThrow(/completed_at/);
    expect(parseRun(run({ created_at: '2028-02-29T10:00:00Z' }), 'x').createdAt).toBe('2028-02-29T10:00:00Z');
  });
});

describe('billableJobMinutes', () => {
  const T = '2026-03-10T10:00:00Z';
  it('bills a job that started and completed at least 1 minute, even with equal timestamps', () => {
    expect(billableJobMinutes(parseJob(job({ started_at: T, completed_at: T }), 'x'))).toBe(1);
    expect(billableJobMinutes(parseJob(job({ started_at: T, completed_at: '2026-03-10T10:00:01Z' }), 'x'))).toBe(1);
    expect(billableJobMinutes(parseJob(job({ started_at: T, completed_at: '2026-03-10T10:01:00Z' }), 'x'))).toBe(1);
    expect(billableJobMinutes(parseJob(job({ started_at: T, completed_at: '2026-03-10T10:01:01Z' }), 'x'))).toBe(2);
  });

  it('still bills nothing for a job that never ran, was skipped, or ran self-hosted', () => {
    expect(billableJobMinutes(parseJob(job({ started_at: null, completed_at: null }), 'x'))).toBeNull();
    expect(billableJobMinutes(parseJob(job({ conclusion: 'skipped', started_at: T, completed_at: T }), 'x'))).toBeNull();
    expect(billableJobMinutes(parseJob(job({ labels: ['self-hosted'], started_at: T, completed_at: T }), 'x'))).toBeNull();
  });
});
