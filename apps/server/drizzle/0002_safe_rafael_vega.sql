CREATE INDEX "action_steps_run_created_idx" ON "action_steps" USING btree ("run_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_runs_chat_created_idx" ON "agent_runs" USING btree ("chat_id","created_at");--> statement-breakpoint
CREATE INDEX "messages_chat_created_idx" ON "messages" USING btree ("chat_id","created_at");