CREATE TABLE "bord"."create_requests" (
	"key" text PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"resource_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "bord"."messages_issue_thread";--> statement-breakpoint
CREATE INDEX "messages_task" ON "bord"."messages" USING btree ("task_id",("id"::numeric)) WHERE "bord"."messages"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "tasks_issue_page" ON "bord"."tasks" USING btree ("issue_id","created_at",("id"::numeric));--> statement-breakpoint
CREATE INDEX "messages_issue_thread" ON "bord"."messages" USING btree ("issue_id","task_id",("id"::numeric));