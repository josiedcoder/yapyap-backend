ALTER TABLE "conversations" ADD COLUMN "unlocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "unlocked_via" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "premium_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "conversations_started_idx" ON "conversations" USING btree ("started_by","unlocked_via","unlocked_at");--> statement-breakpoint
-- Chats that already have messages stay open: nobody loses a conversation they already had.
UPDATE "conversations" SET "unlocked_at" = "created_at", "unlocked_via" = 'legacy' WHERE EXISTS (SELECT 1 FROM "messages" m WHERE m."conversation_id" = "conversations"."id");
