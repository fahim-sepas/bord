DROP INDEX "bord"."inbox_items_user_created";--> statement-breakpoint
DROP INDEX "bord"."issues_updated";--> statement-breakpoint
DROP INDEX "bord"."tasks_approvals";--> statement-breakpoint
CREATE INDEX "issues_created" ON "bord"."issues" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "issues_rank" ON "bord"."issues" USING btree ("rank" collate "C","id");--> statement-breakpoint
CREATE INDEX "inbox_items_user_created" ON "bord"."inbox_items" USING btree ("user_id","created_at","source_event_id","id");--> statement-breakpoint
CREATE INDEX "issues_updated" ON "bord"."issues" USING btree ("updated_at","id");--> statement-breakpoint
CREATE INDEX "tasks_approvals" ON "bord"."tasks" USING btree ("created_at",("id"::numeric)) WHERE "bord"."tasks"."blocked_kind" = 'approval';