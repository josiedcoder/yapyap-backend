ALTER TABLE "game_matches" ADD COLUMN "live_id" uuid;--> statement-breakpoint
ALTER TABLE "game_matches" ADD CONSTRAINT "game_matches_live_id_lives_id_fk" FOREIGN KEY ("live_id") REFERENCES "public"."lives"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_matches_live_idx" ON "game_matches" USING btree ("live_id","created_at");