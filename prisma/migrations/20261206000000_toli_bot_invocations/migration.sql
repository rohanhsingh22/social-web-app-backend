CREATE TABLE "toli_bot_invocations" (
    "question_message_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "toli_bot_invocations_pkey" PRIMARY KEY ("question_message_id"),
    CONSTRAINT "toli_bot_invocations_question_message_id_fkey"
        FOREIGN KEY ("question_message_id") REFERENCES "channel_messages"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "toli_bot_invocations_created_at_idx"
    ON "toli_bot_invocations"("created_at");
