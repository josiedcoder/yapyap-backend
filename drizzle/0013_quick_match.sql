ALTER TABLE "game_matches" ADD COLUMN "open" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "game_matches_open_idx" ON "game_matches" USING btree ("game","status","open");