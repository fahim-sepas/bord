-- Refuse to guess which duplicate an existing unordered blocks/relates_to pair
-- means. Nothing is deleted; the operator resolves the rows and re-runs.
DO $$
DECLARE
  conflicting_pairs bigint;
BEGIN
  SELECT count(*) INTO conflicting_pairs
  FROM (
    SELECT 1
    FROM "bord"."issue_relations"
    WHERE "type" IN ('blocks', 'relates_to')
    GROUP BY "type", LEAST("from_issue_id", "to_issue_id"), GREATEST("from_issue_id", "to_issue_id")
    HAVING count(*) > 1
  ) conflicts;
  IF conflicting_pairs > 0 THEN
    RAISE EXCEPTION 'Cannot add unordered relation index: % conflicting blocks/relates_to pair(s) exist (including opposite-direction duplicates). Resolve them manually before migrating.', conflicting_pairs;
  END IF;
END $$;
--> statement-breakpoint
-- One-time cleanup: resolve legacy issue-wide unread needs_input notices (both
-- task_id and request_kind null) only on issues with no task still blocked.
-- Partially populated (ambiguous), still-pending (blocked task), and modern
-- task-specific notices are preserved. Skip the whole cleanup while an upgrade
-- import is pending ('legacy-import' = '0'): bord.tasks is empty before import,
-- so clearing notices then would erase input requests the import has not yet
-- materialized as tasks.
UPDATE "bord"."inbox_items" AS i
SET "read_at" = now()
WHERE i."kind" = 'needs_input'
  AND i."read_at" IS NULL
  AND i."task_id" IS NULL
  AND i."request_kind" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "bord"."worker_cursors" AS w
    WHERE w."name" = 'legacy-import'
      AND w."position" = '0'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "bord"."tasks" AS t
    WHERE t."issue_id" = i."issue_id"
      AND t."state" = 'blocked'
  );
--> statement-breakpoint
CREATE UNIQUE INDEX "issue_relations_unordered" ON "bord"."issue_relations" USING btree ("type",least("from_issue_id", "to_issue_id"),greatest("from_issue_id", "to_issue_id")) WHERE "bord"."issue_relations"."type" in ('blocks', 'relates_to');
