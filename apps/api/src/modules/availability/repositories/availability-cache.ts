import type { FastifyInstance } from 'fastify';

import { redis } from '@reservio/redis';

import type { LocalDate, Slot } from '../domain/types.js';

const TTL_SECONDS = 90;

type CacheLogger = Pick<FastifyInstance['log'], 'warn'>;

export interface CachedAvailability {
  timezone: string;
  date: LocalDate;
  slots: { startAt: string; endAt: string }[];
}

function buildKey(
  businessId: string,
  resourceId: string,
  serviceId: string,
  date: LocalDate,
): string {
  return `slots:${businessId}:${resourceId}:${serviceId}:${date}`;
}

export class AvailabilityCache {
  constructor(private readonly logger?: CacheLogger) {}

  private warn(
    message: string,
    err: unknown,
    context: Record<string, string>,
  ): void {
    this.logger?.warn({ err, ...context }, message);
  }

  async get(
    businessId: string,
    resourceId: string,
    serviceId: string,
    date: LocalDate,
  ): Promise<CachedAvailability | null> {
    const key = buildKey(businessId, resourceId, serviceId, date);

    let raw: string | null;

    try {
      raw = await redis.get(key);
    } catch (err) {
      this.warn(
        'Availability cache read failed; falling back to database',
        err,
        { key },
      );

      return null;
    }

    if (!raw) return null;

    try {
      return JSON.parse(raw) as CachedAvailability;
    } catch (err) {
      this.warn(
        'Availability cache contains invalid JSON',
        err,
        { key },
      );

      return null;
    }
  }

  async set(
    businessId: string,
    resourceId: string,
    serviceId: string,
    date: LocalDate,
    timezone: string,
    slots: Slot[],
  ): Promise<void> {
    const key = buildKey(businessId, resourceId, serviceId, date);

    const payload: CachedAvailability = {
      timezone,
      date,
      slots: slots.map((slot) => ({
        startAt: slot.startAt.toISOString(),
        endAt: slot.endAt.toISOString(),
      })),
    };

    try {
      await redis.set(
        key,
        JSON.stringify(payload),
        'EX',
        TTL_SECONDS,
      );
    } catch (err) {
      this.warn(
        'Availability cache write failed',
        err,
        { key },
      );
    }
  }

  async invalidateForResource(resourceId: string): Promise<void> {
    await this.invalidateByPattern(
      `slots:*:${resourceId}:*`,
      { resourceId },
    );
  }

  async invalidateForBusiness(businessId: string): Promise<void> {
    await this.invalidateByPattern(
      `slots:${businessId}:*`,
      { businessId },
    );
  }

  async invalidateForService(serviceId: string): Promise<void> {
    await this.invalidateByPattern(
      `slots:*:*:${serviceId}:*`,
      { serviceId },
    );
  }

  private async invalidateByPattern(
    pattern: string,
    context: Record<string, string>,
  ): Promise<void> {
    let cursor = '0';

    try {
      do {
        const [next, batch] = await redis.scan(
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          100,
        );

        if (batch.length > 0) {
          await redis.del(...batch);
        }

        cursor = next;
      } while (cursor !== '0');
    } catch (err) {
      this.warn(
        'Availability cache invalidation failed',
        err,
        context,
      );
    }
  }
}