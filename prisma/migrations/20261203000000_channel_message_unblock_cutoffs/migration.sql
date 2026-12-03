CREATE TABLE "channel_message_cutoffs" (
    "user_low_id" UUID NOT NULL,
    "user_high_id" UUID NOT NULL,
    "unblocked_at" TIMESTAMPTZ(6) NOT NULL,
    "visibility_version" UUID NOT NULL,
    CONSTRAINT "channel_message_cutoffs_pkey" PRIMARY KEY ("user_low_id", "user_high_id"),
    CONSTRAINT "channel_message_cutoffs_user_low_id_fkey" FOREIGN KEY ("user_low_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "channel_message_cutoffs_user_high_id_fkey" FOREIGN KEY ("user_high_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "channel_message_cutoffs_user_high_id_idx" ON "channel_message_cutoffs"("user_high_id");
