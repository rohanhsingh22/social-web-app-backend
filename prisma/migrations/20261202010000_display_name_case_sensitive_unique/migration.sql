BEGIN;

CREATE UNIQUE INDEX "profiles_display_name_key" ON "profiles"("display_name");
CREATE INDEX "profiles_display_name_normalized_display_name_idx"
    ON "profiles"("display_name_normalized", "display_name");

DROP INDEX "profiles_display_name_normalized_key";
DROP INDEX "profiles_display_name_idx";

COMMIT;
