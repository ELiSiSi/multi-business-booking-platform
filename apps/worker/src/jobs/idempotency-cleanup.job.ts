import { Prisma, prisma } from '@reservio/database';
import { IDEMPOTENCY_RETENTION_MS } from '@reservio/shared';

const BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 5;

export interface IdempotencyCleanupOptions {
  now?: Date;
  actorId?: string;
}

export interface IdempotencyCleanupResult {
  deleted: number;
  batches: number;
}

export async function runIdempotencyCleanup(
  options: IdempotencyCleanupOptions = {},
): Promise<IdempotencyCleanupResult> {
  const now = options.now ?? new Date();

  const cutoff = new Date(
    now.getTime() - IDEMPOTENCY_RETENTION_MS,
  );

  const actorFilter =
    options.actorId === undefined
      ? Prisma.empty
      : Prisma.sql`AND "actorId" = ${options.actorId}::uuid`;

  let deleted = 0;
  let batches = 0;

  while (batches < MAX_BATCHES_PER_RUN) {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        WITH candidates AS (
          SELECT "id"
          FROM "IdempotencyKey"
          WHERE "createdAt" <= ${cutoff}
          ${actorFilter}
          ORDER BY "createdAt" ASC, "id" ASC
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        ),
        removed AS (
          DELETE FROM "IdempotencyKey" AS target
          USING candidates
          WHERE target."id" = candidates."id"
          RETURNING target."id"
        )
        SELECT "id" FROM removed
      `,
    );

    batches += 1;
    deleted += rows.length;

    if (rows.length < BATCH_SIZE) {
      break;
    }
  }

  return { deleted, batches };
}

export const idempotencyCleanupJob = runIdempotencyCleanup;
