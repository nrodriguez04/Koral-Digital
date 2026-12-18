CREATE TABLE "automation_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job" text NOT NULL,
	"action" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"lead_id" uuid,
	"summary" text DEFAULT '' NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "automation_actions" ADD CONSTRAINT "automation_actions_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "automation_actions_key_mode_uq" ON "automation_actions" USING btree ("idempotency_key","mode");--> statement-breakpoint
CREATE INDEX "automation_actions_created_idx" ON "automation_actions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "automation_actions_lead_idx" ON "automation_actions" USING btree ("lead_id");--> statement-breakpoint
-- Same defence as 0001: the app connects as the table owner; Supabase API roles get nothing.
ALTER TABLE "automation_actions" ENABLE ROW LEVEL SECURITY;