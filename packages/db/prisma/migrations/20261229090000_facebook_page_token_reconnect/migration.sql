ALTER TABLE "accounts"
ADD COLUMN "requires_reconnect" BOOLEAN NOT NULL DEFAULT false;

UPDATE "accounts"
SET "requires_reconnect" = true
WHERE "platform" = 'FACEBOOK'
  AND EXISTS (
    SELECT 1
    FROM "oauth_tokens"
    WHERE "oauth_tokens"."account_id" = "accounts"."id"
  );
