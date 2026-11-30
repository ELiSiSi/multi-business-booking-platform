import { DateTime } from 'luxon';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates a strict YYYY-MM-DD calendar date.
 * Rejects impossible dates such as 2027-02-31.
 */
export function isValidDateOnly(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }

  const parsed = DateTime.fromISO(value, { zone: 'utc' });

  return parsed.isValid && parsed.toISODate() === value;
}