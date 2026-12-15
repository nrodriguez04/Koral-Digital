ALTER TYPE "public"."staff_role" ADD VALUE 'agent';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "agent_owner_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_agent_owner_id_users_id_fk" FOREIGN KEY ("agent_owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;