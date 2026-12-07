BEGIN;

DROP TRIGGER "purge_toli_bot_before_message_delete" ON "channel_messages";
DROP TRIGGER "purge_toli_bot_before_message_change" ON "channel_messages";
DROP TRIGGER "purge_toli_bot_before_history_withdrawal" ON "users";
DROP FUNCTION "purge_toli_bot_message_replies"();
DROP FUNCTION "purge_toli_bot_author_replies"();

-- Reports with a human target still have a valid subject.
DELETE FROM "reports"
WHERE "target_toli_bot_reply_id" IS NOT NULL
  AND "target_user_id" IS NULL
  AND "target_channel_message_id" IS NULL
  AND "target_direct_message_id" IS NULL;

ALTER TABLE "reports" DROP CONSTRAINT "reports_has_target_check";
ALTER TABLE "reports" DROP COLUMN "target_toli_bot_reply_id";
ALTER TABLE "reports" ADD CONSTRAINT "reports_has_target_check" CHECK (
  "target_user_id" IS NOT NULL
  OR "target_channel_message_id" IS NOT NULL
  OR "target_direct_message_id" IS NOT NULL
);

DROP TABLE "toli_bot_votes";
DROP TABLE "toli_bot_sources";
DROP TABLE "toli_bot_replies";
DROP TABLE "toli_bot_invocations";
DROP TABLE "toli_assistant_preferences";
DROP TYPE "ToliAssistantInvocation";
ALTER TABLE "users" DROP COLUMN "toli_ai_history_since";

COMMIT;
