CREATE TYPE "ChannelReactionEmoji" AS ENUM ('thumbs_up', 'heart', 'laugh', 'wow', 'sad', 'fire');

CREATE TABLE "channel_message_reactions" (
    "message_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "emoji" "ChannelReactionEmoji" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "channel_message_reactions_pkey" PRIMARY KEY ("message_id", "user_id", "emoji"),
    CONSTRAINT "channel_message_reactions_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "channel_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "channel_message_reactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "channel_message_reactions_user_id_idx" ON "channel_message_reactions" ("user_id");
