-- Manual order within a project: unique fractional index keys, compared bytewise (COLLATE "C").
ALTER TABLE "bord"."issues" ADD COLUMN "rank" text COLLATE "C";--> statement-breakpoint
-- Existing issues keep the order the board showed them in (priority, then most recently
-- updated), as integer keys "d0000", "d0001", … (fractional-indexing: head "d" = 4 base-62 digits).
WITH ordered AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "project_id"
    ORDER BY CASE "priority" WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
      "updated_at" DESC, "id" DESC
  ) - 1 AS n
  FROM "bord"."issues"
)
UPDATE "bord"."issues" i SET "rank" = 'd'
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', ((o.n / 238328) % 62)::int + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', ((o.n / 3844) % 62)::int + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', ((o.n / 62) % 62)::int + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', (o.n % 62)::int + 1, 1)
FROM ordered o WHERE i."id" = o."id";--> statement-breakpoint
ALTER TABLE "bord"."issues" ALTER COLUMN "rank" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "issues_project_rank" ON "bord"."issues" USING btree ("project_id","rank");
