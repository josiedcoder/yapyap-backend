CREATE INDEX "events_starts_idx" ON "events" USING btree ("starts_at");--> statement-breakpoint
CREATE INDEX "events_host_idx" ON "events" USING btree ("host_id","starts_at");--> statement-breakpoint
CREATE INDEX "gift_sends_from_idx" ON "gift_sends" USING btree ("from_id","created_at");--> statement-breakpoint
CREATE INDEX "gift_sends_time_idx" ON "gift_sends" USING btree ("created_at");