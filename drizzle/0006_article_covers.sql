ALTER TABLE "articles" ADD COLUMN "created_by_id" uuid;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "cover_file" text;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "cover_alt" text;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "cover_width" integer;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "cover_height" integer;--> statement-breakpoint
ALTER TABLE "articles" ADD CONSTRAINT "articles_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;