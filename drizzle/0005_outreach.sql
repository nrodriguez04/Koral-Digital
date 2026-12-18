CREATE TABLE "outreach_enrollments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"contact_id" uuid,
	"email" text NOT NULL,
	"contact_name" text NOT NULL,
	"company_name" text NOT NULL,
	"country" text DEFAULT 'US' NOT NULL,
	"status" text NOT NULL,
	"research_notes" text DEFAULT '' NOT NULL,
	"drafted_by_id" uuid,
	"approved_by_id" uuid,
	"approved_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"thread_id" text,
	"first_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outreach_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"scheduled_for" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"provider_message_id" text,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outreach_suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"value" text NOT NULL,
	"kind" text DEFAULT 'email' NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_drafted_by_id_users_id_fk" FOREIGN KEY ("drafted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_approved_by_id_users_id_fk" FOREIGN KEY ("approved_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_messages" ADD CONSTRAINT "outreach_messages_enrollment_id_outreach_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."outreach_enrollments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_suppressions" ADD CONSTRAINT "outreach_suppressions_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outreach_enrollments_status_idx" ON "outreach_enrollments" USING btree ("status");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_email_idx" ON "outreach_enrollments" USING btree ("email");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_lead_idx" ON "outreach_enrollments" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_thread_idx" ON "outreach_enrollments" USING btree ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_messages_step_uq" ON "outreach_messages" USING btree ("enrollment_id","step");--> statement-breakpoint
CREATE INDEX "outreach_messages_due_idx" ON "outreach_messages" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "outreach_messages_sent_idx" ON "outreach_messages" USING btree ("sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_suppressions_value_uq" ON "outreach_suppressions" USING btree ("value");--> statement-breakpoint
-- Same defence as 0001: the app connects as the table owner; Supabase API roles get nothing.
ALTER TABLE "outreach_enrollments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outreach_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outreach_suppressions" ENABLE ROW LEVEL SECURITY;
