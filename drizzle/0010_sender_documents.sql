CREATE TYPE "public"."sender_document_kind" AS ENUM('AUTHORIZATION_LETTER', 'BUSINESS_REGISTRATION', 'GENERAL_INFORMATION_SHEET', 'SIGNATORY_ID');--> statement-breakpoint
CREATE TABLE "sender_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"sender_identity_id" uuid NOT NULL,
	"kind" "sender_document_kind" NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content_encrypted" "bytea" NOT NULL,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sender_documents" ADD CONSTRAINT "sender_documents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sender_documents" ADD CONSTRAINT "sender_documents_sender_identity_id_sender_identities_id_fk" FOREIGN KEY ("sender_identity_id") REFERENCES "public"."sender_identities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sender_documents" ADD CONSTRAINT "sender_documents_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sender_documents_sender_idx" ON "sender_documents" USING btree ("sender_identity_id");--> statement-breakpoint
CREATE INDEX "sender_documents_org_idx" ON "sender_documents" USING btree ("organization_id");