
-- Add the column as nullable to preserve existing refresh tokens.
ALTER TABLE "RefreshToken"
ADD COLUMN "familyId" UUID;

-- Preserve existing token rotation chains.
-- The oldest token (without a predecessor) identifies the family.
WITH RECURSIVE "TokenFamilies" ("tokenId", "familyId") AS (
    SELECT token."id", token."id"
    FROM "RefreshToken" AS token
    WHERE NOT EXISTS (
        SELECT 1
        FROM "RefreshToken" AS predecessor
        WHERE predecessor."replacedById" = token."id"
    )

    UNION

    SELECT next_token."id", families."familyId"
    FROM "TokenFamilies" AS families
    INNER JOIN "RefreshToken" AS current_token
        ON current_token."id" = families."tokenId"
    INNER JOIN "RefreshToken" AS next_token
        ON next_token."id" = current_token."replacedById"
    WHERE next_token."userId" = current_token."userId"
)
UPDATE "RefreshToken" AS token
SET "familyId" = families."familyId"
FROM "TokenFamilies" AS families
WHERE token."id" = families."tokenId";

-- Give detached legacy records their own family.
UPDATE "RefreshToken"
SET "familyId" = "id"
WHERE "familyId" IS NULL;

-- Enforce the required constraint after backfilling.
ALTER TABLE "RefreshToken"
ALTER COLUMN "familyId" SET NOT NULL;

-- Index family revocation queries.
CREATE INDEX "RefreshToken_familyId_revokedAt_idx"
ON "RefreshToken"("familyId", "revokedAt");
