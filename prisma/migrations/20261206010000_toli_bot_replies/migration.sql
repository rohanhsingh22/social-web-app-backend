ALTER TABLE "users" ADD COLUMN "toli_ai_history_since" TIMESTAMPTZ(6);
ALTER TABLE "toli_bot_invocations"
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "available_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "finished_at" TIMESTAMPTZ(6);
CREATE INDEX "toli_bot_invocations_finished_at_available_at_idx"
  ON "toli_bot_invocations" ("finished_at", "available_at");

CREATE TABLE "toli_bot_replies" (
  "question_id" UUID PRIMARY KEY REFERENCES "toli_bot_invocations"("question_message_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "body" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "hidden_at" TIMESTAMPTZ(6)
);
CREATE INDEX "toli_bot_replies_expires_at_idx" ON "toli_bot_replies" ("expires_at");

CREATE TABLE "toli_bot_sources" (
  "question_id" UUID NOT NULL REFERENCES "toli_bot_replies"("question_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "message_id" UUID NOT NULL REFERENCES "channel_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "cited" BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY ("question_id", "message_id")
);
CREATE INDEX "toli_bot_sources_message_id_idx" ON "toli_bot_sources" ("message_id");

ALTER TABLE "reports" ADD COLUMN "target_toli_bot_reply_id" UUID;
ALTER TABLE "reports" ADD CONSTRAINT "reports_target_toli_bot_reply_id_fkey"
  FOREIGN KEY ("target_toli_bot_reply_id") REFERENCES "toli_bot_replies"("question_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reports" DROP CONSTRAINT IF EXISTS "reports_has_target_check";
ALTER TABLE "reports" ADD CONSTRAINT "reports_has_target_check" CHECK (
  "target_user_id" IS NOT NULL OR "target_channel_message_id" IS NOT NULL
  OR "target_direct_message_id" IS NOT NULL OR "target_toli_bot_reply_id" IS NOT NULL
);
CREATE INDEX "reports_target_toli_bot_reply_id_idx" ON "reports" ("target_toli_bot_reply_id");

CREATE FUNCTION "purge_toli_bot_message_replies"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "toli_bot_replies"
  WHERE "question_id" = OLD."id" OR "question_id" IN (
    SELECT "question_id" FROM "toli_bot_sources" WHERE "message_id" = OLD."id"
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "purge_toli_bot_before_message_delete"
  BEFORE DELETE ON "channel_messages"
  FOR EACH ROW EXECUTE FUNCTION "purge_toli_bot_message_replies"();

CREATE TRIGGER "purge_toli_bot_before_message_change"
  BEFORE UPDATE OF "body", "status" ON "channel_messages"
  FOR EACH ROW WHEN (OLD."body" IS DISTINCT FROM NEW."body" OR OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "purge_toli_bot_message_replies"();

CREATE FUNCTION "purge_toli_bot_author_replies"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "toli_bot_replies" WHERE "question_id" IN (
    SELECT source."question_id" FROM "toli_bot_sources" source
    JOIN "channel_messages" message ON message."id" = source."message_id"
    WHERE message."sender_id" = OLD."id"
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER "purge_toli_bot_before_history_withdrawal"
  BEFORE UPDATE OF "toli_ai_history_since" ON "users"
  FOR EACH ROW WHEN (OLD."toli_ai_history_since" IS NOT NULL AND NEW."toli_ai_history_since" IS NULL)
  EXECUTE FUNCTION "purge_toli_bot_author_replies"();
