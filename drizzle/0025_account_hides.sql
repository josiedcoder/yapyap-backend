CREATE TABLE "account_hides" (
	"a_id" uuid NOT NULL,
	"b_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_hides_a_id_b_id_pk" PRIMARY KEY("a_id","b_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "hide_follows" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "account_hides" ADD CONSTRAINT "account_hides_a_id_users_id_fk" FOREIGN KEY ("a_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_hides" ADD CONSTRAINT "account_hides_b_id_users_id_fk" FOREIGN KEY ("b_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_hides" ADD CONSTRAINT "account_hides_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_hides_b_idx" ON "account_hides" USING btree ("b_id");