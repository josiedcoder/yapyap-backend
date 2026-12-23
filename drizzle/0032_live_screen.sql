ALTER TABLE "lives" ADD COLUMN "seats" integer;--> statement-breakpoint
ALTER TABLE "lives" ADD COLUMN "goal_text" text;--> statement-breakpoint
ALTER TABLE "lives" ADD COLUMN "goal_target" integer;--> statement-breakpoint
ALTER TABLE "lives" ADD COLUMN "likes" integer DEFAULT 0 NOT NULL;