CREATE TABLE "home_messages" (
    "id" UUID NOT NULL,
    "home_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "home_messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "home_messages_home_id_fkey" FOREIGN KEY ("home_id")
        REFERENCES "homes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "home_messages_sender_id_fkey" FOREIGN KEY ("sender_id")
        REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "home_messages_home_id_sender_id_client_id_key"
    ON "home_messages"("home_id", "sender_id", "client_id");
CREATE INDEX "home_messages_home_id_created_at_id_idx"
    ON "home_messages"("home_id", "created_at" DESC, "id" DESC);
CREATE INDEX "home_messages_sender_id_id_idx" ON "home_messages"("sender_id", "id");
