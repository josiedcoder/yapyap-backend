CREATE TYPE "public"."match_player_status" AS ENUM('invited', 'joined', 'declined', 'left');--> statement-breakpoint
CREATE TYPE "public"."match_status" AS ENUM('waiting', 'playing', 'done', 'cancelled');--> statement-breakpoint
CREATE TABLE "game_matches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game" text NOT NULL,
	"host_id" uuid NOT NULL,
	"status" "match_status" DEFAULT 'waiting' NOT NULL,
	"seats" jsonb,
	"state" jsonb,
	"version" integer DEFAULT 0 NOT NULL,
	"turn_deadline" timestamp with time zone,
	"winner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "game_players" (
	"match_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" "match_player_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	CONSTRAINT "game_players_match_id_user_id_pk" PRIMARY KEY("match_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "game_matches" ADD CONSTRAINT "game_matches_host_id_users_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_matches" ADD CONSTRAINT "game_matches_winner_id_users_id_fk" FOREIGN KEY ("winner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_players" ADD CONSTRAINT "game_players_match_id_game_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."game_matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_players" ADD CONSTRAINT "game_players_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_matches_clock_idx" ON "game_matches" USING btree ("status","turn_deadline");--> statement-breakpoint
CREATE INDEX "game_matches_host_idx" ON "game_matches" USING btree ("host_id","created_at");--> statement-breakpoint
CREATE INDEX "game_players_user_idx" ON "game_players" USING btree ("user_id","status");