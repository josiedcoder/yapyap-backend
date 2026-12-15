ALTER TABLE "users" ADD COLUMN "photos" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
-- The photo people already had becomes the first in their gallery.
UPDATE "users" SET "photos" = ARRAY["photo"] WHERE "photo" IS NOT NULL;
