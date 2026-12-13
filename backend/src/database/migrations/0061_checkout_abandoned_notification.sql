ALTER TABLE "automation_runs" ALTER COLUMN "canonical_customer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "internal_notifications" ALTER COLUMN "opportunity_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "internal_notifications" ALTER COLUMN "canonical_customer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "internal_notifications" ADD COLUMN "automation_id" uuid;--> statement-breakpoint
ALTER TABLE "internal_notifications" ADD COLUMN "checkout_session_id" uuid;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "internal_notifications" ADD CONSTRAINT "internal_notifications_automation_id_automation_definitions_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automation_definitions"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "internal_notifications" ADD CONSTRAINT "internal_notifications_checkout_session_id_checkout_sessions_id_fk" FOREIGN KEY ("checkout_session_id") REFERENCES "public"."checkout_sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "internal_notifications_checkout_automation_unique" ON "internal_notifications" USING btree ("checkout_session_id","automation_id");--> statement-breakpoint
ALTER TABLE "internal_notifications" ADD CONSTRAINT "internal_notifications_source_check" CHECK ((
      "internal_notifications"."opportunity_id" is not null and "internal_notifications"."canonical_customer_id" is not null
      and "internal_notifications"."checkout_session_id" is null and "internal_notifications"."automation_id" is null
    ) or (
      "internal_notifications"."checkout_session_id" is not null and "internal_notifications"."automation_id" is not null
      and "internal_notifications"."opportunity_id" is null and "internal_notifications"."canonical_customer_id" is null
    ));