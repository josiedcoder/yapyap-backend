CREATE TABLE "pk_battles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"live_a" uuid NOT NULL,
	"live_b" uuid NOT NULL,
	"host_a" uuid NOT NULL,
	"host_b" uuid NOT NULL,
	"status" text DEFAULT 'invited' NOT NULL,
	"score_a" integer DEFAULT 0 NOT NULL,
	"score_b" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"punish_until" timestamp with time zone,
	"winner" text,
	"demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lives" ADD COLUMN "pk_waiting_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pk_wins" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pk_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pk_battles" ADD CONSTRAINT "pk_battles_live_a_lives_id_fk" FOREIGN KEY ("live_a") REFERENCES "public"."lives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pk_battles" ADD CONSTRAINT "pk_battles_live_b_lives_id_fk" FOREIGN KEY ("live_b") REFERENCES "public"."lives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pk_battles" ADD CONSTRAINT "pk_battles_host_a_users_id_fk" FOREIGN KEY ("host_a") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pk_battles" ADD CONSTRAINT "pk_battles_host_b_users_id_fk" FOREIGN KEY ("host_b") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pk_battles_status_idx" ON "pk_battles" USING btree ("status");--> statement-breakpoint
CREATE INDEX "pk_battles_live_a_idx" ON "pk_battles" USING btree ("live_a");--> statement-breakpoint
CREATE INDEX "pk_battles_live_b_idx" ON "pk_battles" USING btree ("live_b");