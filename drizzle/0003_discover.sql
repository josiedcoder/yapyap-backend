ALTER TABLE "users" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "town" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "discoverable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Accounts from before this choice existed were already on Discover.
UPDATE "users" SET "discoverable" = true WHERE "profile_done";
