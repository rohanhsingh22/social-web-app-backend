-- Release legacy solo owners while keeping the rooms that hold their invitations.
DELETE FROM "home_memberships" AS owner
WHERE owner."role" = 'OWNER'
  AND NOT EXISTS (
    SELECT 1
    FROM "home_memberships" AS peer
    WHERE peer."home_id" = owner."home_id"
      AND peer."user_id" <> owner."user_id"
  );
