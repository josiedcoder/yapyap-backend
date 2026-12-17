ALTER TYPE "public"."match_player_status" ADD VALUE 'requested';--> statement-breakpoint
ALTER TABLE "game_matches" ADD COLUMN "solo" boolean DEFAULT false NOT NULL;