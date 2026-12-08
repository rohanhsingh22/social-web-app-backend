ALTER TABLE "auth_identities" ADD COLUMN "is_additional" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "sessions" ADD COLUMN "auth_identity_id" UUID;

CREATE INDEX "sessions_auth_identity_id_idx" ON "sessions"("auth_identity_id");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_auth_identity_id_fkey"
  FOREIGN KEY ("auth_identity_id") REFERENCES "auth_identities"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
