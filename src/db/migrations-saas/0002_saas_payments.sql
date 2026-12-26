CREATE TABLE "invoice_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"order_id" uuid,
	"title" text NOT NULL,
	"tax_no" text NOT NULL,
	"email" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"invoice_no" text,
	"download_url" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_invoice_requests_status" CHECK ("invoice_requests"."status" IN ('requested','processing','issued','rejected')),
	CONSTRAINT "chk_invoice_requests_amount" CHECK ("invoice_requests"."amount_minor" > 0)
);
--> statement-breakpoint
CREATE TABLE "reconcile_diffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bill_date" date NOT NULL,
	"provider" text NOT NULL,
	"diff_type" text NOT NULL,
	"out_trade_no" text,
	"out_refund_no" text,
	"provider_trade_no" text,
	"local_amount_minor" integer,
	"provider_amount_minor" integer,
	"resolved" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_reconcile_diffs_type" CHECK ("reconcile_diffs"."diff_type" IN ('missing_local','missing_remote','amount_mismatch','status_mismatch'))
);
--> statement-breakpoint
ALTER TABLE "payment_order_items" ADD COLUMN "fulfilled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_order_items" ADD COLUMN "fulfill_result" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD COLUMN "refunded_minor" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD COLUMN "risk_flag" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD COLUMN "risk_reason" text;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_order_id_payment_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."payment_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_invoice_requests_ws" ON "invoice_requests" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_invoice_requests_status" ON "invoice_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_reconcile_diffs_date" ON "reconcile_diffs" USING btree ("bill_date","provider");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reconcile_diffs_row" ON "reconcile_diffs" USING btree ("bill_date","provider","diff_type","out_trade_no","out_refund_no");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_payment_orders_ws_idempotency" ON "payment_orders" USING btree ("workspace_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "idx_payment_refunds_ws" ON "payment_refunds" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "chk_payment_orders_refunded" CHECK ("payment_orders"."refunded_minor" >= 0 AND "payment_orders"."refunded_minor" <= "payment_orders"."amount_minor");