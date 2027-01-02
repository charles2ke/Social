CREATE TABLE "analytics_capture_claims" (
    "post_id" TEXT NOT NULL,
    "platform" "Platform" NOT NULL,
    "claim_token" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "analytics_capture_claims_pkey" PRIMARY KEY ("post_id", "platform")
);

CREATE INDEX "analytics_capture_claims_expires_at_idx" ON "analytics_capture_claims"("expires_at");

ALTER TABLE "analytics_capture_claims"
    ADD CONSTRAINT "analytics_capture_claims_post_id_fkey"
    FOREIGN KEY ("post_id") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO
$$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'social_worker') THEN
    REVOKE ALL ON "analytics_capture_claims" FROM social_worker;
  END IF;
END
$$;
