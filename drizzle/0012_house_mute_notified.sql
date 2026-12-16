ALTER TABLE "house_members" ADD COLUMN "muted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "house_members" ADD COLUMN "notified_at" timestamp with time zone;