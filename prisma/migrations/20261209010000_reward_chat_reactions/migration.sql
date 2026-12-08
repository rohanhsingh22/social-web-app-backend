CREATE TYPE "ChatReactionScope" AS ENUM ('channel', 'dm', 'home');
CREATE TABLE "chat_reaction_credits" (
  "scope" "ChatReactionScope" NOT NULL,
  "message_id" UUID NOT NULL,
  "reactor_id" UUID NOT NULL,
  "reacted" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "chat_reaction_credits_pkey" PRIMARY KEY ("scope", "message_id", "reactor_id"),
  CONSTRAINT "chat_reaction_credits_reactor_id_fkey" FOREIGN KEY ("reactor_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "chat_reaction_credits_reactor_id_idx" ON "chat_reaction_credits"("reactor_id");

-- Mark existing pairs as seen without minting retroactive coins.
INSERT INTO "chat_reaction_credits" ("scope", "message_id", "reactor_id")
SELECT DISTINCT 'channel'::"ChatReactionScope", "message_id", "user_id" FROM "channel_message_reactions";
