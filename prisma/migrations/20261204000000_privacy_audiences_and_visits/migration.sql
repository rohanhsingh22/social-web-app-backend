CREATE TYPE "ThoughtAudience" AS ENUM ('public', 'connections');

ALTER TABLE "thoughts" ADD COLUMN "audience" "ThoughtAudience" NOT NULL DEFAULT 'public';

ALTER TABLE "user_settings"
    ADD COLUMN "home_invites_connections_only" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "share_profile_visits" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "profile_visits" (
    "profile_user_id" UUID NOT NULL,
    "visitor_id" UUID NOT NULL,
    "visited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "profile_visits_pkey" PRIMARY KEY ("profile_user_id", "visitor_id"),
    CONSTRAINT "profile_visits_profile_user_id_fkey" FOREIGN KEY ("profile_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "profile_visits_visitor_id_fkey" FOREIGN KEY ("visitor_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "profile_visits_profile_user_id_visited_at_idx" ON "profile_visits" ("profile_user_id", "visited_at" DESC);
CREATE INDEX "profile_visits_visitor_id_idx" ON "profile_visits" ("visitor_id");
CREATE INDEX "profile_visits_visited_at_idx" ON "profile_visits" ("visited_at");
