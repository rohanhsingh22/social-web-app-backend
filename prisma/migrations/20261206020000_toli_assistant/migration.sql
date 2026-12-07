BEGIN;

CREATE TYPE "ToliAssistantInvocation" AS ENUM ('mention', 'help', 'greeting');
ALTER TABLE "toli_bot_invocations" ADD COLUMN "kind" "ToliAssistantInvocation" NOT NULL DEFAULT 'mention';
ALTER TABLE "toli_bot_replies"
  ADD COLUMN "pinned_at" TIMESTAMPTZ(6),
  ADD COLUMN "published_at" TIMESTAMPTZ(6),
  ADD COLUMN "activity" JSONB;
CREATE INDEX "toli_bot_replies_pinned_at_idx" ON "toli_bot_replies" ("pinned_at");

CREATE TABLE "toli_assistant_preferences" (
  "user_id" UUID PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "proactive" BOOLEAN NOT NULL DEFAULT FALSE,
  "caught_up_at" TIMESTAMPTZ(6),
  "caught_up_channel_id" UUID
);

CREATE TABLE "toli_bot_votes" (
  "question_id" UUID NOT NULL REFERENCES "toli_bot_replies"("question_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "choice" INTEGER NOT NULL CHECK ("choice" BETWEEN 0 AND 4),
  PRIMARY KEY ("question_id", "user_id")
);
CREATE INDEX "toli_bot_votes_user_id_idx" ON "toli_bot_votes" ("user_id");

COMMIT;
