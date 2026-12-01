import {
  buildSyncPlan,
  normalizeIdentifier,
  matchesIdentifier,
  syncMonth,
  safeMessage,
  classifySyncError,
  makeRetryPlan,
} from './sync-run.logic';
import type { SyncRunView } from './sync-run.types';

describe('unified sync domain', () => {
  it('adds rating plan and SIM prerequisites in order before monthly sources', () => {
    expect(buildSyncPlan(['monthlyUsage']).map((s) => s.id)).toEqual([
      'ratingPlans',
      'sims',
      'members',
      'masterUsage',
      'simUsage',
      'finalize',
    ]);
    expect(buildSyncPlan(['groupSims']).map((s) => s.id)).toEqual([
      'groupSims',
    ]);
  });
  it('defaults to all steps and deduplicates requested jobs', () => {
    expect(buildSyncPlan().map((s) => s.id)).toEqual([
      'ratingPlans',
      'groupSims',
      'sims',
      'members',
      'masterUsage',
      'simUsage',
      'finalize',
    ]);
    expect(
      buildSyncPlan(['sims', 'sims']).filter((s) => s.id === 'sims'),
    ).toHaveLength(1);
  });
  it('normalizes local phone prefixes before losing leading zeroes and matches exactly', () => {
    expect(normalizeIdentifier('0912345678')).toBe('84912345678');
    expect(normalizeIdentifier('452021184838763')).toBe('452021184838763');
    expect(
      matchesIdentifier(
        { msisdn: 841388217531, imsi: 452021184838763 },
        '84138821753',
      ),
    ).toBe(false);
    expect(
      matchesIdentifier(
        { msisdn: 841388217531, imsi: 452021184838763 },
        '452021184838763',
      ),
    ).toBe(true);
  });
  it('uses Vietnam month across the UTC boundary', () => {
    expect(syncMonth(new Date('2026-11-30T16:59:59Z'))).toBe('2026-11');
    expect(syncMonth(new Date('2026-11-30T17:00:00Z'))).toBe('2026-12');
  });
  it('redacts credentials in upstream messages without dumping Axios config', () => {
    const raw =
      'Authorization: Bearer opaque-secret password=private-key https://host/path?token=secret';
    expect(safeMessage(raw)).not.toMatch(
      /opaque-secret|private-key|token=secret/,
    );
  });
  it('classifies transient HTTP and DB failures but never retries invalid input', () => {
    expect(
      classifySyncError({ response: { status: 500 } }, 'http').retryable,
    ).toBe(true);
    expect(
      classifySyncError({ response: { status: 404 } }, 'http').retryable,
    ).toBe(false);
    expect(classifySyncError({ code: 'P2034' }, 'db').retryable).toBe(true);
    expect(classifySyncError({ code: 'P2003' }, 'db').retryable).toBe(false);
  });
  it('discloses unfinished-step replay after interruption and blocks old monthly replay', () => {
    const run = {
      id: 'original',
      status: 'interrupted',
      jobs: ['monthlyUsage'],
      scope: { mode: 'all' },
      month: '2026-11',
      steps: buildSyncPlan(['monthlyUsage']),
    } as SyncRunView;
    const plan = makeRetryPlan(run, [], '2026-12');
    expect(plan.replaySteps).toContain('sims');
    expect(plan.replaySteps).not.toContain('masterUsage');
    expect(plan.blockedReasons.length).toBeGreaterThan(0);
    expect(plan.reasons.length).toBeGreaterThan(0);
  });
});
