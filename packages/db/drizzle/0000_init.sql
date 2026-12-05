CREATE SCHEMA IF NOT EXISTS "bord";
--> statement-breakpoint
CREATE TYPE "bord"."inbox_kind" AS ENUM('assigned', 'mentioned', 'state_changed', 'commented', 'needs_input', 'task_completed', 'task_failed');--> statement-breakpoint
CREATE TYPE "bord"."issue_state" AS ENUM('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled');--> statement-breakpoint
CREATE TYPE "bord"."priority" AS ENUM('urgent', 'high', 'medium', 'low', 'none');--> statement-breakpoint
CREATE TYPE "bord"."relation_type" AS ENUM('blocks', 'relates_to', 'duplicate_of');--> statement-breakpoint
CREATE TYPE "bord"."role" AS ENUM('admin', 'member');--> statement-breakpoint
CREATE TYPE "bord"."view_layout" AS ENUM('list', 'kanban');--> statement-breakpoint
CREATE TABLE "bord"."agent_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"project_id" uuid,
	"prefix" text NOT NULL,
	"hashed_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "agent_keys_hashed_key_unique" UNIQUE("hashed_key")
);
--> statement-breakpoint
CREATE TABLE "bord"."event_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"actor_user_id" uuid,
	"actor_agent_name" text,
	"project_id" uuid,
	"issue_id" uuid,
	"message_id" text,
	"user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bord"."inbox_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "bord"."inbox_kind" NOT NULL,
	"issue_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_agent_name" text,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "bord"."issue_relations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" "bord"."relation_type" NOT NULL,
	"from_issue_id" uuid NOT NULL,
	"to_issue_id" uuid NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_by_agent_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_relations_not_self" CHECK ("bord"."issue_relations"."from_issue_id" <> "bord"."issue_relations"."to_issue_id")
);
--> statement-breakpoint
CREATE TABLE "bord"."issues" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state" "bord"."issue_state" DEFAULT 'backlog' NOT NULL,
	"priority" "bord"."priority" DEFAULT 'none' NOT NULL,
	"assignee_user_id" uuid,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"due_date" date,
	"estimate" smallint,
	"needs_input" boolean DEFAULT false NOT NULL,
	"board_thread_id" text,
	"created_by_user_id" uuid NOT NULL,
	"created_by_agent_key_id" uuid,
	"created_by_agent_name" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B')) STORED,
	CONSTRAINT "issues_board_thread_id_unique" UNIQUE("board_thread_id"),
	CONSTRAINT "issues_estimate" CHECK ("bord"."issues"."estimate" is null or "bord"."issues"."estimate" in (1, 2, 3, 5, 8))
);
--> statement-breakpoint
CREATE TABLE "bord"."projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"require_agent_task_approval" boolean DEFAULT false NOT NULL,
	"board_channel" text NOT NULL,
	"issue_seq" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_key_unique" UNIQUE("key"),
	CONSTRAINT "projects_board_channel_unique" UNIQUE("board_channel")
);
--> statement-breakpoint
CREATE TABLE "bord"."saved_views" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"layout" "bord"."view_layout" DEFAULT 'list' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bord"."users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"display_name" text NOT NULL,
	"email" text,
	"role" "bord"."role" DEFAULT 'member' NOT NULL,
	"avatar_url" text,
	"external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username"),
	CONSTRAINT "users_external_id_unique" UNIQUE("external_id")
);
--> statement-breakpoint
CREATE TABLE "bord"."webhooks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"events" text[] DEFAULT '{}'::text[] NOT NULL,
	"project_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bord"."agent_keys" ADD CONSTRAINT "agent_keys_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "bord"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."agent_keys" ADD CONSTRAINT "agent_keys_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "bord"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD CONSTRAINT "inbox_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "bord"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD CONSTRAINT "inbox_items_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "bord"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."inbox_items" ADD CONSTRAINT "inbox_items_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "bord"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issue_relations" ADD CONSTRAINT "issue_relations_from_issue_id_issues_id_fk" FOREIGN KEY ("from_issue_id") REFERENCES "bord"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issue_relations" ADD CONSTRAINT "issue_relations_to_issue_id_issues_id_fk" FOREIGN KEY ("to_issue_id") REFERENCES "bord"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issue_relations" ADD CONSTRAINT "issue_relations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "bord"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issues" ADD CONSTRAINT "issues_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "bord"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issues" ADD CONSTRAINT "issues_assignee_user_id_users_id_fk" FOREIGN KEY ("assignee_user_id") REFERENCES "bord"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issues" ADD CONSTRAINT "issues_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "bord"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."issues" ADD CONSTRAINT "issues_created_by_agent_key_id_agent_keys_id_fk" FOREIGN KEY ("created_by_agent_key_id") REFERENCES "bord"."agent_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."saved_views" ADD CONSTRAINT "saved_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "bord"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bord"."webhooks" ADD CONSTRAINT "webhooks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "bord"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_keys_owner" ON "bord"."agent_keys" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "event_log_issue" ON "bord"."event_log" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "inbox_items_user_created" ON "bord"."inbox_items" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_relations_unique" ON "bord"."issue_relations" USING btree ("type","from_issue_id","to_issue_id");--> statement-breakpoint
CREATE INDEX "issue_relations_to" ON "bord"."issue_relations" USING btree ("to_issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issues_project_number" ON "bord"."issues" USING btree ("project_id","number");--> statement-breakpoint
CREATE INDEX "issues_project_state" ON "bord"."issues" USING btree ("project_id","state");--> statement-breakpoint
CREATE INDEX "issues_assignee" ON "bord"."issues" USING btree ("assignee_user_id");--> statement-breakpoint
CREATE INDEX "issues_updated" ON "bord"."issues" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "issues_labels" ON "bord"."issues" USING gin ("labels");--> statement-breakpoint
CREATE INDEX "issues_search" ON "bord"."issues" USING gin ("search");--> statement-breakpoint
CREATE INDEX "saved_views_user" ON "bord"."saved_views" USING btree ("user_id");