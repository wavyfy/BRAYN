CREATE TABLE IF NOT EXISTS "erasure_ledger_applied" (
	"event_id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"seq" bigint,
	"source" text NOT NULL,
	"note" text,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erasure_ledger_applied_workspace_idx" ON "erasure_ledger_applied" USING btree ("workspace_id");