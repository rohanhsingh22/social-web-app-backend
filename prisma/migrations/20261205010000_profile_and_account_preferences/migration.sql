ALTER TYPE "NotificationType" ADD VALUE 'channel_mention';

ALTER TABLE "profiles"
  ADD COLUMN "status_text" TEXT,
  ADD COLUMN "status_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "pinned_thought_id" UUID;

ALTER TABLE "user_settings"
  ADD COLUMN "notifications" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "connection_requests" TEXT NOT NULL DEFAULT 'everyone',
  ADD COLUMN "direct_messages" TEXT NOT NULL DEFAULT 'connections';
