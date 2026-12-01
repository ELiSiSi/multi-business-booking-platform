import { Prisma, prisma } from '@reservio/database';
import { REFRESH_TOKEN_RETENTION_GRACE_MS } from '@reservio/shared';

const MAX_FAMILIES_PER_RUN = 100;

export interface RefreshTokenCleanupOptions {
  now?: Date;
  familyIds?: string[];
}

export interface RefreshTokenCleanupResult {
  scannedFamilies: number;
  deletedFamilies: number;
  deletedTokens: number;
}

interface FamilyCandidate {
  familyId: string;
}

interface FamilyTokenRow {
  id: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function runRefreshTokenCleanup(
  options: RefreshTokenCleanupOptions = {},
): Promise<RefreshTokenCleanupResult> {
  const now = options.now ?? new Date();

  const cutoff = new Date(
    now.getTime() - REFRESH_TOKEN_RETENTION_GRACE_MS,
  );

  const familyFilter =
    options.familyIds === undefined
      ? Prisma.empty
      : options.familyIds.length === 0
        ? Prisma.sql`AND FALSE`
        : Prisma.sql`
            AND expired."familyId" IN (
              ${Prisma.join(
                options.familyIds.map(
                  (id) => Prisma.sql`${id}::uuid`,
                ),
              )}
            )
          `;

  // Candidate selection:
  // 1. At least one token must be expired beyond the grace period.
  // 2. No token in the family may still be unexpired.
  // 3. No token may have been revoked within the grace period.
  const candidates = await prisma.$queryRaw<FamilyCandidate[]>(
    Prisma.sql`
      SELECT DISTINCT expired."familyId"
      FROM "RefreshToken" AS expired
      WHERE expired."expiresAt" <= ${cutoff}

      ${familyFilter}

      AND NOT EXISTS (
        SELECT 1
        FROM "RefreshToken" AS newer
        WHERE newer."familyId" = expired."familyId"
          AND newer."expiresAt" > ${cutoff}
      )

      AND NOT EXISTS (
        SELECT 1
        FROM "RefreshToken" AS recently_revoked
        WHERE recently_revoked."familyId" = expired."familyId"
          AND recently_revoked."revokedAt" > ${cutoff}
      )

      ORDER BY expired."familyId" ASC
      LIMIT ${MAX_FAMILIES_PER_RUN}
    `,
  );

  let deletedFamilies = 0;
  let deletedTokens = 0;

  for (const { familyId } of candidates) {
    // Lock and re-check the entire family inside a transaction.
    // This protects against concurrent refresh-token rotation.
    const count = await prisma.$transaction(async (tx) => {
      const tokens = await tx.$queryRaw<FamilyTokenRow[]>`
        SELECT "id", "expiresAt", "revokedAt"
        FROM "RefreshToken"
        WHERE "familyId" = ${familyId}::uuid
        FOR UPDATE
      `;

      if (tokens.length === 0) {
        return 0;
      }

      const stillRetained = tokens.some((token) => {
        const expirationIsRecent =
          token.expiresAt.getTime() > cutoff.getTime();

        const revocationIsRecent =
          token.revokedAt !== null &&
          token.revokedAt.getTime() > cutoff.getTime();

        return expirationIsRecent || revocationIsRecent;
      });

      if (stillRetained) {
        return 0;
      }

      const result = await tx.refreshToken.deleteMany({
        where: { familyId },
      });

      return result.count;
    });

    if (count > 0) {
      deletedFamilies += 1;
      deletedTokens += count;
    }
  }

  return {
    scannedFamilies: candidates.length,
    deletedFamilies,
    deletedTokens,
  };
}

export const refreshTokenCleanupJob = runRefreshTokenCleanup;
