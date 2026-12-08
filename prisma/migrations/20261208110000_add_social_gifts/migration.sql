ALTER TYPE "NotificationType" ADD VALUE 'gift_received';
ALTER TABLE "user_settings" ADD COLUMN "show_gift_totals" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "direct_messages" ADD COLUMN "gift_key" TEXT;

CREATE TABLE "social_gifts" (
  "id" UUID NOT NULL,
  "sender_id" UUID NOT NULL,
  "recipient_id" UUID NOT NULL,
  "request_id" UUID NOT NULL,
  "gift_key" TEXT NOT NULL,
  "coin_cost" INTEGER NOT NULL CHECK ("coin_cost" > 0),
  "appreciation_points" INTEGER NOT NULL CHECK ("appreciation_points" > 0),
  "source" TEXT NOT NULL,
  "source_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "social_gifts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "social_gifts_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "social_gifts_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "social_gifts_sender_id_request_id_key" ON "social_gifts"("sender_id", "request_id");
CREATE INDEX "social_gifts_sender_id_created_at_idx" ON "social_gifts"("sender_id", "created_at");
CREATE INDEX "social_gifts_recipient_id_created_at_idx" ON "social_gifts"("recipient_id", "created_at");

CREATE TABLE "coin_activity_claims" (
  "user_id" UUID NOT NULL,
  "activity_key" TEXT NOT NULL,
  "period_start" DATE NOT NULL,
  CONSTRAINT "coin_activity_claims_pkey" PRIMARY KEY ("user_id", "activity_key", "period_start"),
  CONSTRAINT "coin_activity_claims_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
