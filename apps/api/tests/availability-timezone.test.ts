import { describe, expect, it } from 'vitest';

import { localDayBounds } from '../src/modules/availability/domain/_time.js';

describe('localDayBounds', () => {
  it('returns a 23-hour day during DST spring forward', () => {
    const bounds = localDayBounds(
      '2026-03-08',
      'America/New_York',
    );

    expect(bounds.start.toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );

    expect(bounds.end.toISOString()).toBe(
      '2026-03-09T04:00:00.000Z',
    );

    const duration =
      (bounds.end.getTime() - bounds.start.getTime()) / 3_600_000;

    expect(duration).toBe(23);
  });

  it('returns a 25-hour day during DST fall back', () => {
    const bounds = localDayBounds(
      '2026-11-01',
      'America/New_York',
    );

    expect(bounds.start.toISOString()).toBe(
      '2026-11-01T04:00:00.000Z',
    );

    expect(bounds.end.toISOString()).toBe(
      '2026-11-02T05:00:00.000Z',
    );

    const duration =
      (bounds.end.getTime() - bounds.start.getTime()) / 3_600_000;

    expect(duration).toBe(25);
  });

  it('returns a 24-hour day when there is no DST transition', () => {
    const bounds = localDayBounds(
      '2026-01-15',
      'Africa/Cairo',
    );

    const duration =
      (bounds.end.getTime() - bounds.start.getTime()) / 3_600_000;

    expect(duration).toBe(24);
  });

  it('uses an exclusive end boundary', () => {
    const bounds = localDayBounds(
      '2026-03-08',
      'America/New_York',
    );

    expect(bounds.start.getTime()).toBeLessThan(bounds.end.getTime());
  });
});