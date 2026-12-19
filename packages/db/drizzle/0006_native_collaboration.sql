CREATE SEQUENCE "bord"."message_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "bord"."activity" (
	"position" bigserial PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"issue_id" uuid,
	"task_id" text,
	"entry" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bord"."attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" bigint NOT NULL,
	"object_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bord"."messages" (
	"id" text PRIMARY KEY DEFAULT nextval('bord.message_id_seq')::text NOT NULL,
	"project_id" uuid NOT NULL,
	"issue_id" uuid,
	"task_id" text,
	"parent_id" text,
	"body" text NOT NULL,
	"author" jsonb,
	"author_display" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bord"."task_dependencies" (
	"task_id" text NOT NULL,
	"needs_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "task_dependency_not_self" CHECK ("bord"."task_dependencies"."task_id" <> "bord"."task_dependencies"."needs_id")
);
--> statement-breakpoint
CREATE TABLE "bord"."tasks" (
	"id" text PRIMARY KEY DEFAULT nextval('bord.message_id_seq')::text NOT NULL,
	"issue_id" uuid NOT NULL,
	"text" text NOT NULL,
	"state" text NOT NULL,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" jsonb,
	"last_actor" jsonb,
	"assigned_to" text,
	"claim_actor" jsonb,
	"claim_until" timestamp with time zone,
	"epoch" integer DEFAULT 0 NOT NULL,
	"token_hash" text,
	"blocked_kind" text,
	"blocked_reason" text,
	"result" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_state" CHECK ("bord"."tasks"."state" IN ('waiting','ready','claimed','blocked','completed','failed','canceled')),
	CONSTRAINT "tasks_proof" CHECK (CASE WHEN "bord"."tasks"."state" = 'claimed'
    THEN "bord"."tasks"."claim_actor" IS NOT NULL AND "bord"."tasks"."claim_until" IS NOT NULL AND "bord"."tasks"."token_hash" IS NOT NULL
    ELSE "bord"."tasks"."claim_actor" IS NULL AND "bord"."tasks"."claim_until" IS NULL AND "bord"."tasks"."token_hash" IS NULL END)
);
--> statement-breakpoint
DROP INDEX "bord"."event_log_issue";--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD COLUMN "source_event_id" bigint;--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD COLUMN "task_id" text;--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD COLUMN "request_kind" text;--> statement-breakpoint
ALTER TABLE "bord"."activity" ADD CONSTRAINT "activity_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "bord"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."messages" ADD CONSTRAINT "messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "bord"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."task_dependencies" ADD CONSTRAINT "task_dependencies_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "bord"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."task_dependencies" ADD CONSTRAINT "task_dependencies_needs_id_tasks_id_fk" FOREIGN KEY ("needs_id") REFERENCES "bord"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."tasks" ADD CONSTRAINT "tasks_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "bord"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_issue" ON "bord"."activity" USING btree ("issue_id","position");--> statement-breakpoint
CREATE INDEX "activity_project" ON "bord"."activity" USING btree ("project_id","position");--> statement-breakpoint
CREATE INDEX "attachments_message" ON "bord"."attachments" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "messages_issue_thread" ON "bord"."messages" USING btree ("issue_id","task_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_dependencies_pair" ON "bord"."task_dependencies" USING btree ("task_id","needs_id");--> statement-breakpoint
CREATE INDEX "task_dependents" ON "bord"."task_dependencies" USING btree ("needs_id");--> statement-breakpoint
CREATE INDEX "tasks_issue_state" ON "bord"."tasks" USING btree ("issue_id","state");--> statement-breakpoint
CREATE INDEX "tasks_expiration" ON "bord"."tasks" USING btree ("claim_until") WHERE "bord"."tasks"."state" = 'claimed';--> statement-breakpoint
CREATE INDEX "tasks_approvals" ON "bord"."tasks" USING btree ("created_at","id") WHERE "bord"."tasks"."blocked_kind" = 'approval';--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_event_recipient" ON "bord"."inbox_items" USING btree ("source_event_id","user_id","kind");--> statement-breakpoint
CREATE INDEX "event_log_issue" ON "bord"."event_log" USING btree ("issue_id","id");
--> statement-breakpoint
-- Both public streams use increasing cursor values. Lock BEFORE statement
-- defaults allocate IDs so a later insert cannot commit past a pending one.
-- Keep CACHE 1 and the same lock key for transactions writing both streams.
ALTER SEQUENCE bord.event_log_id_seq CACHE 1 NO CYCLE;
--> statement-breakpoint
CREATE FUNCTION bord.order_stream_writes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(1651470948, 1);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER order_event_log BEFORE INSERT ON bord.event_log
  FOR EACH STATEMENT EXECUTE FUNCTION bord.order_stream_writes();
--> statement-breakpoint
CREATE TRIGGER order_activity BEFORE INSERT ON bord.activity
  FOR EACH STATEMENT EXECUTE FUNCTION bord.order_stream_writes();
--> statement-breakpoint
-- On upgrades, keep writers stopped until the final export has been imported.
-- Fresh installations never create or query legacy relations at runtime.
DO $$
BEGIN
  IF to_regclass('public.board_messages') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.board_messages) THEN
      INSERT INTO bord.worker_cursors(name, position) VALUES ('legacy-import', '0');
    END IF;
  END IF;
END $$;
