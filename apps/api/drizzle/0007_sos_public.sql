ALTER TABLE "emergency" ALTER COLUMN "reporter_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "emergency" ADD COLUMN "guest_name" varchar(80);--> statement-breakpoint
ALTER TABLE "emergency" ADD COLUMN "guest_mobile" varchar(15);--> statement-breakpoint
ALTER TABLE "emergency_setting" ADD COLUMN "public_sos_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_guest_request_uq" ON "emergency" USING btree ("client_request_id") WHERE "emergency"."reporter_id" is null;--> statement-breakpoint
CREATE INDEX "emergency_guest_mobile_idx" ON "emergency" USING btree ("guest_mobile","created_at") WHERE "emergency"."guest_mobile" is not null;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_reporter_ck" CHECK ("emergency"."reporter_id" is not null or "emergency"."guest_mobile" is not null or "emergency"."redacted_at" is not null);