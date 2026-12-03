ALTER TABLE "profiles"
    ADD COLUMN "display_name_changed_at" TIMESTAMPTZ(6),
    ADD COLUMN "toli_changed_at" TIMESTAMPTZ(6);

ALTER TABLE "user_settings"
    ADD COLUMN "hide_home_online" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "allow_home_invites" BOOLEAN NOT NULL DEFAULT true;
