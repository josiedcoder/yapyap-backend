ALTER TABLE "events" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "region" text;--> statement-breakpoint
UPDATE "events" SET "country" = "users"."country" FROM "users" WHERE "users"."id" = "events"."host_id" AND "events"."country" IS NULL;
