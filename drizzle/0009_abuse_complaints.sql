CREATE TABLE "abuse_complaints" (
	"reference" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"detail_encrypted" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"assigned_to" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "abuse_complaints" ADD CONSTRAINT "abuse_complaints_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "abuse_complaints" ADD CONSTRAINT "abuse_complaints_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "abuse_complaints_status_idx" ON "abuse_complaints" USING btree ("status","updated_at");