CREATE TABLE "model_catalog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model_id" text NOT NULL,
	"display_name" text NOT NULL,
	"modalities" text[] DEFAULT '{}'::text[] NOT NULL,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"min_plan" text,
	"input_price_credits" numeric(20, 6) DEFAULT '0' NOT NULL,
	"output_price_credits" numeric(20, 6) DEFAULT '0' NOT NULL,
	"unit" text,
	"source" text DEFAULT 'seed' NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_model_catalog_source" CHECK ("model_catalog"."source" IN ('seed','discovered','manual'))
);
--> statement-breakpoint
CREATE TABLE "pricing_catalog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"metric" text NOT NULL,
	"unit" text NOT NULL,
	"unit_price_credits" numeric(20, 6) NOT NULL,
	"provider_cost_minor" numeric(20, 6),
	"enabled" boolean DEFAULT true NOT NULL,
	"effective_from" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"provider" text NOT NULL,
	"label" text,
	"base_url" text,
	"secret_ciphertext" text NOT NULL,
	"secret_key_version" integer DEFAULT 1 NOT NULL,
	"key_hint" text,
	"extra" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_model_catalog_provider_model" ON "model_catalog" USING btree ("provider","model_id");--> statement-breakpoint
CREATE INDEX "idx_model_catalog_enabled" ON "model_catalog" USING btree ("enabled","provider");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pricing_catalog_key" ON "pricing_catalog" USING btree ("provider","model","metric","effective_from");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_provider_creds_ws_provider" ON "provider_credentials" USING btree ("workspace_id","provider");--> statement-breakpoint
CREATE INDEX "idx_provider_creds_provider" ON "provider_credentials" USING btree ("provider");