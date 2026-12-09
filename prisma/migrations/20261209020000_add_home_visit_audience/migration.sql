CREATE TYPE "HomeVisitAudience" AS ENUM ('off', 'connections', 'signed_in');

ALTER TABLE "user_settings"
ADD COLUMN "home_visit_audience" "HomeVisitAudience" NOT NULL DEFAULT 'off';
