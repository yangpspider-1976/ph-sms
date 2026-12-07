ALTER TABLE "inquiries" ADD COLUMN "monthly_forecast" integer;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "expected_monthly_messages" integer;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "daily_credit_limit" bigint;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "monthly_credit_limit" bigint;