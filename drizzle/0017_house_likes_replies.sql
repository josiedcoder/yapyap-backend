CREATE TABLE "house_post_likes" (
	"post_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "house_post_likes_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "house_posts" ADD COLUMN "reply_to" uuid;--> statement-breakpoint
ALTER TABLE "house_post_likes" ADD CONSTRAINT "house_post_likes_post_id_house_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."house_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "house_post_likes" ADD CONSTRAINT "house_post_likes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "house_posts" ADD CONSTRAINT "house_posts_reply_to_house_posts_id_fk" FOREIGN KEY ("reply_to") REFERENCES "public"."house_posts"("id") ON DELETE set null ON UPDATE no action;