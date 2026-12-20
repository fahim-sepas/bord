CREATE TABLE "bord"."issue_task_counts" (
	"issue_id" uuid PRIMARY KEY NOT NULL,
	"ready" integer DEFAULT 0 NOT NULL,
	"claimed" integer DEFAULT 0 NOT NULL,
	"waiting" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"blocked" integer DEFAULT 0 NOT NULL,
	"approvals" integer DEFAULT 0 NOT NULL,
	"completed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "issue_task_counts_nonnegative" CHECK ("bord"."issue_task_counts"."ready" >= 0 AND "bord"."issue_task_counts"."claimed" >= 0 AND "bord"."issue_task_counts"."waiting" >= 0 AND "bord"."issue_task_counts"."failed" >= 0 AND "bord"."issue_task_counts"."blocked" >= 0 AND "bord"."issue_task_counts"."approvals" >= 0 AND "bord"."issue_task_counts"."completed" >= 0)
);
--> statement-breakpoint
ALTER TABLE "bord"."tasks" ADD COLUMN "last_actor_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bord"."issue_task_counts" ADD CONSTRAINT "issue_task_counts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "bord"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Backfill the last attributable human/agent action from task_event history in
-- one set-based pass. Match stable actor identity (kind + nonempty
-- boardActorId), not mutable display names or agent key metadata. System
-- actors, lease expiry and automatic dependency release do not count. Without
-- a reliable matching event, fall back to task creation time; updated_at also
-- moves for renewals and automatic transitions, so never use it.
WITH "attributable" AS MATERIALIZED (
  SELECT
    t."id" AS "task_id",
    max(a."created_at") AS "last_actor_at"
  FROM "bord"."tasks" AS t
  LEFT JOIN "bord"."activity" AS a
    ON a."task_id" = t."id"
    AND a."entry"->>'kind' = 'task_event'
    AND a."entry"->>'event' NOT IN ('task.expired', 'task.ready')
    AND a."entry"->'actor'->>'kind' IN ('user', 'agent')
    AND COALESCE(a."entry"->'actor'->>'boardActorId', '') <> ''
    AND t."last_actor" IS NOT NULL
    AND t."last_actor"->>'kind' IN ('user', 'agent')
    AND COALESCE(t."last_actor"->>'boardActorId', '') <> ''
    AND a."entry"->'actor'->>'kind' = t."last_actor"->>'kind'
    AND a."entry"->'actor'->>'boardActorId' = t."last_actor"->>'boardActorId'
  WHERE t."last_actor_at" IS NULL
  GROUP BY t."id", t."created_at"
)
UPDATE "bord"."tasks" AS t
SET "last_actor_at" = COALESCE(h."last_actor_at", t."created_at")
FROM "attributable" AS h
WHERE h."task_id" = t."id";
--> statement-breakpoint
INSERT INTO "bord"."issue_task_counts" (
  "issue_id",
  "ready",
  "claimed",
  "waiting",
  "failed",
  "blocked",
  "approvals",
  "completed"
)
SELECT
  i."id",
  count(*) FILTER (WHERE t."state" = 'ready')::integer,
  count(*) FILTER (WHERE t."state" = 'claimed')::integer,
  count(*) FILTER (WHERE t."state" = 'waiting')::integer,
  count(*) FILTER (WHERE t."state" = 'failed')::integer,
  count(*) FILTER (WHERE t."state" = 'blocked')::integer,
  count(*) FILTER (WHERE t."state" = 'blocked' AND t."blocked_kind" = 'approval')::integer,
  count(*) FILTER (WHERE t."state" = 'completed')::integer
FROM "bord"."issues" AS i
LEFT JOIN "bord"."tasks" AS t ON t."issue_id" = i."id"
GROUP BY i."id";
--> statement-breakpoint
CREATE FUNCTION "bord"."maintain_issue_task_counts"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_issue_id uuid;
  new_issue_id uuid;
  old_ready integer := 0;
  old_claimed integer := 0;
  old_waiting integer := 0;
  old_failed integer := 0;
  old_blocked integer := 0;
  old_approvals integer := 0;
  old_completed integer := 0;
  new_ready integer := 0;
  new_claimed integer := 0;
  new_waiting integer := 0;
  new_failed integer := 0;
  new_blocked integer := 0;
  new_approvals integer := 0;
  new_completed integer := 0;
  v_ready integer;
  v_claimed integer;
  v_waiting integer;
  v_failed integer;
  v_blocked integer;
  v_approvals integer;
  v_completed integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_issue_id := OLD."issue_id";
    old_ready := (OLD."state" = 'ready')::integer;
    old_claimed := (OLD."state" = 'claimed')::integer;
    old_waiting := (OLD."state" = 'waiting')::integer;
    old_failed := (OLD."state" = 'failed')::integer;
    old_blocked := (OLD."state" = 'blocked')::integer;
    old_approvals := ((OLD."state" = 'blocked' AND OLD."blocked_kind" = 'approval') IS TRUE)::integer;
    old_completed := (OLD."state" = 'completed')::integer;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    new_issue_id := NEW."issue_id";
    new_ready := (NEW."state" = 'ready')::integer;
    new_claimed := (NEW."state" = 'claimed')::integer;
    new_waiting := (NEW."state" = 'waiting')::integer;
    new_failed := (NEW."state" = 'failed')::integer;
    new_blocked := (NEW."state" = 'blocked')::integer;
    new_approvals := ((NEW."state" = 'blocked' AND NEW."blocked_kind" = 'approval') IS TRUE)::integer;
    new_completed := (NEW."state" = 'completed')::integer;
  END IF;

  -- Same-issue updates become one delta write; skip irrelevant or no-op edits.
  IF TG_OP = 'UPDATE' AND old_issue_id = new_issue_id THEN
    v_ready := new_ready - old_ready;
    v_claimed := new_claimed - old_claimed;
    v_waiting := new_waiting - old_waiting;
    v_failed := new_failed - old_failed;
    v_blocked := new_blocked - old_blocked;
    v_approvals := new_approvals - old_approvals;
    v_completed := new_completed - old_completed;
    IF v_ready = 0 AND v_claimed = 0 AND v_waiting = 0 AND v_failed = 0
      AND v_blocked = 0 AND v_approvals = 0 AND v_completed = 0 THEN
      RETURN NULL;
    END IF;
    INSERT INTO "bord"."issue_task_counts" AS c (
      "issue_id", "ready", "claimed", "waiting", "failed", "blocked", "approvals", "completed"
    )
    SELECT
      new_issue_id,
      GREATEST(v_ready, 0),
      GREATEST(v_claimed, 0),
      GREATEST(v_waiting, 0),
      GREATEST(v_failed, 0),
      GREATEST(v_blocked, 0),
      GREATEST(v_approvals, 0),
      GREATEST(v_completed, 0)
    WHERE EXISTS (SELECT 1 FROM "bord"."issues" AS i WHERE i."id" = new_issue_id)
    ON CONFLICT ("issue_id") DO UPDATE SET
      "ready" = GREATEST(0, c."ready" + v_ready),
      "claimed" = GREATEST(0, c."claimed" + v_claimed),
      "waiting" = GREATEST(0, c."waiting" + v_waiting),
      "failed" = GREATEST(0, c."failed" + v_failed),
      "blocked" = GREATEST(0, c."blocked" + v_blocked),
      "approvals" = GREATEST(0, c."approvals" + v_approvals),
      "completed" = GREATEST(0, c."completed" + v_completed);
    RETURN NULL;
  END IF;

  -- Remove the old row's contribution (delete, or move to another issue). Decrements
  -- only update an existing aggregate: a cascade-deleted issue must not be resurrected.
  IF TG_OP <> 'INSERT'
    AND (old_ready + old_claimed + old_waiting + old_failed + old_blocked + old_approvals + old_completed) > 0 THEN
    UPDATE "bord"."issue_task_counts" AS c
    SET
      "ready" = GREATEST(0, c."ready" - old_ready),
      "claimed" = GREATEST(0, c."claimed" - old_claimed),
      "waiting" = GREATEST(0, c."waiting" - old_waiting),
      "failed" = GREATEST(0, c."failed" - old_failed),
      "blocked" = GREATEST(0, c."blocked" - old_blocked),
      "approvals" = GREATEST(0, c."approvals" - old_approvals),
      "completed" = GREATEST(0, c."completed" - old_completed)
    WHERE c."issue_id" = old_issue_id;
  END IF;

  -- Add the new row's contribution (insert, or move to another issue), creating the
  -- aggregate if needed. The parent guard prevents FK violations on cascading deletes.
  IF TG_OP <> 'DELETE'
    AND (new_ready + new_claimed + new_waiting + new_failed + new_blocked + new_approvals + new_completed) > 0 THEN
    INSERT INTO "bord"."issue_task_counts" AS c (
      "issue_id", "ready", "claimed", "waiting", "failed", "blocked", "approvals", "completed"
    )
    SELECT
      new_issue_id, new_ready, new_claimed, new_waiting, new_failed, new_blocked, new_approvals, new_completed
    WHERE EXISTS (SELECT 1 FROM "bord"."issues" AS i WHERE i."id" = new_issue_id)
    ON CONFLICT ("issue_id") DO UPDATE SET
      "ready" = GREATEST(0, c."ready" + new_ready),
      "claimed" = GREATEST(0, c."claimed" + new_claimed),
      "waiting" = GREATEST(0, c."waiting" + new_waiting),
      "failed" = GREATEST(0, c."failed" + new_failed),
      "blocked" = GREATEST(0, c."blocked" + new_blocked),
      "approvals" = GREATEST(0, c."approvals" + new_approvals),
      "completed" = GREATEST(0, c."completed" + new_completed);
  END IF;

  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "bord"."reset_issue_task_counts_on_truncate"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE "bord"."issue_task_counts"
  SET
    "ready" = 0,
    "claimed" = 0,
    "waiting" = 0,
    "failed" = 0,
    "blocked" = 0,
    "approvals" = 0,
    "completed" = 0;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tasks_issue_task_counts_insert"
  AFTER INSERT ON "bord"."tasks"
  FOR EACH ROW EXECUTE FUNCTION "bord"."maintain_issue_task_counts"();
--> statement-breakpoint
CREATE TRIGGER "tasks_issue_task_counts_update"
  AFTER UPDATE OF "issue_id", "state", "blocked_kind" ON "bord"."tasks"
  FOR EACH ROW EXECUTE FUNCTION "bord"."maintain_issue_task_counts"();
--> statement-breakpoint
CREATE TRIGGER "tasks_issue_task_counts_delete"
  AFTER DELETE ON "bord"."tasks"
  FOR EACH ROW EXECUTE FUNCTION "bord"."maintain_issue_task_counts"();
--> statement-breakpoint
CREATE TRIGGER "tasks_issue_task_counts_truncate"
  AFTER TRUNCATE ON "bord"."tasks"
  FOR EACH STATEMENT EXECUTE FUNCTION "bord"."reset_issue_task_counts_on_truncate"();
