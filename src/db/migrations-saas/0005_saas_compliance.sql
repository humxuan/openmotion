CREATE TABLE "ai_content_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"explicit_visible" boolean DEFAULT false NOT NULL,
	"metadata_formats" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"label" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_ai_content_labels_target_type" CHECK ("ai_content_labels"."target_type" IN ('asset','export','generation'))
);
--> statement-breakpoint
CREATE TABLE "content_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"reporter_user_id" uuid,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"reason" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'open' NOT NULL,
	"moderation_flag_id" uuid,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_content_reports_status" CHECK ("content_reports"."status" IN ('open','reviewing','resolved','dismissed')),
	CONSTRAINT "chk_content_reports_target_type" CHECK ("content_reports"."target_type" IN ('project','asset','text','user','generation','agent_run','workspace','other'))
);
--> statement-breakpoint
CREATE TABLE "moderation_flags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"status" text DEFAULT 'flagged' NOT NULL,
	"categories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_by" uuid,
	"created_by_type" text DEFAULT 'system' NOT NULL,
	"cleared_by" uuid,
	"cleared_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_moderation_flags_status" CHECK ("moderation_flags"."status" IN ('flagged','cleared')),
	CONSTRAINT "chk_moderation_flags_target_type" CHECK ("moderation_flags"."target_type" IN ('project','asset','generation','user','text','agent_run','workspace','other'))
);
--> statement-breakpoint
CREATE TABLE "privacy_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"note" text,
	"resolution_note" text,
	"processed_by" uuid,
	"processed_at" timestamp with time zone,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_privacy_requests_type" CHECK ("privacy_requests"."type" IN ('export','delete')),
	CONSTRAINT "chk_privacy_requests_status" CHECK ("privacy_requests"."status" IN ('pending','processing','completed','rejected'))
);
--> statement-breakpoint
ALTER TABLE "ai_content_labels" ADD CONSTRAINT "ai_content_labels_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_reporter_user_id_users_id_fk" FOREIGN KEY ("reporter_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_moderation_flag_id_moderation_flags_id_fk" FOREIGN KEY ("moderation_flag_id") REFERENCES "public"."moderation_flags"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_flags" ADD CONSTRAINT "moderation_flags_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_flags" ADD CONSTRAINT "moderation_flags_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_flags" ADD CONSTRAINT "moderation_flags_cleared_by_users_id_fk" FOREIGN KEY ("cleared_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privacy_requests" ADD CONSTRAINT "privacy_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privacy_requests" ADD CONSTRAINT "privacy_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privacy_requests" ADD CONSTRAINT "privacy_requests_processed_by_users_id_fk" FOREIGN KEY ("processed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_content_labels_target" ON "ai_content_labels" USING btree ("workspace_id","target_type","target_id");--> statement-breakpoint
CREATE INDEX "idx_ai_content_labels_ws_time" ON "ai_content_labels" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_content_reports_ws_status" ON "content_reports" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "idx_content_reports_target" ON "content_reports" USING btree ("workspace_id","target_type","target_id");--> statement-breakpoint
CREATE INDEX "idx_moderation_flags_target" ON "moderation_flags" USING btree ("workspace_id","target_type","target_id","status");--> statement-breakpoint
CREATE INDEX "idx_moderation_flags_ws_time" ON "moderation_flags" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_privacy_requests_ws_time" ON "privacy_requests" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_privacy_requests_user" ON "privacy_requests" USING btree ("workspace_id","user_id","created_at");