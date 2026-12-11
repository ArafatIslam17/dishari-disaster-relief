CREATE TABLE "emergency" (
	"emergency_id" uuid PRIMARY KEY NOT NULL,
	"reference" varchar(12) NOT NULL,
	"operation_id" uuid NOT NULL,
	"area_id" uuid,
	"reporter_id" uuid NOT NULL,
	"client_request_id" uuid NOT NULL,
	"category" varchar(20) NOT NULL,
	"priority" varchar(10) NOT NULL,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"description" varchar(1000),
	"assistance_needed" varchar(500),
	"people_affected" integer,
	"additional_info" varchar(500),
	"location_source" varchar(8) NOT NULL,
	"latitude" numeric(9, 6),
	"longitude" numeric(9, 6),
	"accuracy_m" integer,
	"location_captured_at" timestamp with time zone,
	"device_lat" numeric(9, 6),
	"device_lng" numeric(9, 6),
	"device_accuracy_m" integer,
	"address_text" varchar(300),
	"assigned_volunteer_id" uuid,
	"assigned_organisation_id" uuid,
	"assigned_at" timestamp with time zone,
	"escalation_level" integer DEFAULT 0 NOT NULL,
	"escalated_at" timestamp with time zone,
	"escalate_due_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"closed_by" uuid,
	"close_reason" varchar(300),
	"reported_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "emergency_category_ck" CHECK ("emergency"."category" in ('trapped','flood','fire','medical','collapse','food_water','rescue','missing_person','other')),
	CONSTRAINT "emergency_priority_ck" CHECK ("emergency"."priority" in ('critical','high','medium','low')),
	CONSTRAINT "emergency_status_ck" CHECK ("emergency"."status" in ('pending','assigned','accepted','responding','arrived','in_progress','resolved','cancelled','escalated')),
	CONSTRAINT "emergency_location_source_ck" CHECK ("emergency"."location_source" in ('gps','map','address')),
	CONSTRAINT "emergency_coords_ck" CHECK (("emergency"."latitude" is null) = ("emergency"."longitude" is null)),
	CONSTRAINT "emergency_location_ck" CHECK ("emergency"."redacted_at" is not null or ("emergency"."location_source" = 'address') = ("emergency"."latitude" is null)),
	CONSTRAINT "emergency_accuracy_ck" CHECK ("emergency"."accuracy_m" is null or ("emergency"."accuracy_m" >= 0 and "emergency"."location_source" = 'gps')),
	CONSTRAINT "emergency_people_ck" CHECK ("emergency"."people_affected" is null or "emergency"."people_affected" between 1 and 100000),
	CONSTRAINT "emergency_assignee_ck" CHECK (("emergency"."status" in ('assigned','accepted','responding','arrived','in_progress')) <= ("emergency"."assigned_volunteer_id" is not null)
          and ("emergency"."status" <> 'pending' or "emergency"."assigned_volunteer_id" is null)),
	CONSTRAINT "emergency_version_ck" CHECK ("emergency"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "emergency_assignment" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"emergency_id" uuid NOT NULL,
	"volunteer_id" uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"assigned_by" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"status" varchar(10) DEFAULT 'active' NOT NULL,
	"note" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "emergency_assignment_kind_ck" CHECK ("emergency_assignment"."kind" in ('claimed','assigned','reassigned')),
	CONSTRAINT "emergency_assignment_status_ck" CHECK ("emergency_assignment"."status" in ('active','released','completed','replaced','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "emergency_media" (
	"media_id" uuid PRIMARY KEY NOT NULL,
	"emergency_id" uuid NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"kind" varchar(5) NOT NULL,
	"mime" varchar(40) NOT NULL,
	"size_bytes" integer NOT NULL,
	"duration_sec" integer,
	"storage" varchar(8) NOT NULL,
	"storage_key" varchar(200) NOT NULL,
	"status" varchar(8) DEFAULT 'pending' NOT NULL,
	"failure_reason" varchar(60),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "emergency_media_kind_ck" CHECK ("emergency_media"."kind" in ('image','video')),
	CONSTRAINT "emergency_media_status_ck" CHECK ("emergency_media"."status" in ('pending','ready','failed','deleted')),
	CONSTRAINT "emergency_media_storage_ck" CHECK ("emergency_media"."storage" in ('local','s3')),
	CONSTRAINT "emergency_media_size_ck" CHECK ("emergency_media"."size_bytes" > 0 and "emergency_media"."size_bytes" <= 20971520)
);
--> statement-breakpoint
CREATE TABLE "emergency_setting" (
	"id" integer PRIMARY KEY NOT NULL,
	"sos_enabled" boolean DEFAULT true NOT NULL,
	"escalate_after_minutes" integer DEFAULT 10 NOT NULL,
	"share_reporter_phone" boolean DEFAULT true NOT NULL,
	"max_open_per_reporter" integer DEFAULT 3 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emergency_setting_singleton_ck" CHECK ("emergency_setting"."id" = 1),
	CONSTRAINT "emergency_setting_escalate_ck" CHECK ("emergency_setting"."escalate_after_minutes" between 2 and 1440),
	CONSTRAINT "emergency_setting_open_ck" CHECK ("emergency_setting"."max_open_per_reporter" between 1 and 20)
);
--> statement-breakpoint
CREATE TABLE "emergency_status_event" (
	"event_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "emergency_status_event_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"emergency_id" uuid NOT NULL,
	"from_status" varchar(12),
	"to_status" varchar(12) NOT NULL,
	"action" varchar(20) NOT NULL,
	"actor_user_id" uuid,
	"actor_role" varchar(25),
	"note" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "volunteer_availability" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"status" varchar(10) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volunteer_availability_ck" CHECK ("volunteer_availability"."status" in ('available','busy','off_duty'))
);
--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_area_id_area_area_id_fk" FOREIGN KEY ("area_id") REFERENCES "public"."area"("area_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_reporter_id_app_user_user_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_assigned_volunteer_id_app_user_user_id_fk" FOREIGN KEY ("assigned_volunteer_id") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_assigned_organisation_id_organisation_organisation_id_fk" FOREIGN KEY ("assigned_organisation_id") REFERENCES "public"."organisation"("organisation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency" ADD CONSTRAINT "emergency_closed_by_app_user_user_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_assignment" ADD CONSTRAINT "emergency_assignment_emergency_id_emergency_emergency_id_fk" FOREIGN KEY ("emergency_id") REFERENCES "public"."emergency"("emergency_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_assignment" ADD CONSTRAINT "emergency_assignment_volunteer_id_app_user_user_id_fk" FOREIGN KEY ("volunteer_id") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_assignment" ADD CONSTRAINT "emergency_assignment_organisation_id_organisation_organisation_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisation"("organisation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_assignment" ADD CONSTRAINT "emergency_assignment_assigned_by_app_user_user_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_media" ADD CONSTRAINT "emergency_media_emergency_id_emergency_emergency_id_fk" FOREIGN KEY ("emergency_id") REFERENCES "public"."emergency"("emergency_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_media" ADD CONSTRAINT "emergency_media_uploaded_by_app_user_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_setting" ADD CONSTRAINT "emergency_setting_updated_by_app_user_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_status_event" ADD CONSTRAINT "emergency_status_event_emergency_id_emergency_emergency_id_fk" FOREIGN KEY ("emergency_id") REFERENCES "public"."emergency"("emergency_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergency_status_event" ADD CONSTRAINT "emergency_status_event_actor_user_id_app_user_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "volunteer_availability" ADD CONSTRAINT "volunteer_availability_user_id_app_user_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_reference_uq" ON "emergency" USING btree ("reference");--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_client_request_uq" ON "emergency" USING btree ("reporter_id","client_request_id");--> statement-breakpoint
CREATE INDEX "emergency_op_status_idx" ON "emergency" USING btree ("operation_id","status","created_at");--> statement-breakpoint
CREATE INDEX "emergency_reporter_idx" ON "emergency" USING btree ("reporter_id","created_at");--> statement-breakpoint
CREATE INDEX "emergency_assignee_idx" ON "emergency" USING btree ("assigned_volunteer_id","status");--> statement-breakpoint
CREATE INDEX "emergency_escalate_due_idx" ON "emergency" USING btree ("escalate_due_at") WHERE "emergency"."escalate_due_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_assignment_active_uq" ON "emergency_assignment" USING btree ("emergency_id") WHERE "emergency_assignment"."status" = 'active';--> statement-breakpoint
CREATE INDEX "emergency_assignment_volunteer_idx" ON "emergency_assignment" USING btree ("volunteer_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "emergency_media_key_uq" ON "emergency_media" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "emergency_media_emergency_idx" ON "emergency_media" USING btree ("emergency_id","created_at");--> statement-breakpoint
CREATE INDEX "emergency_status_event_idx" ON "emergency_status_event" USING btree ("emergency_id","created_at");--> statement-breakpoint
-- SOS status history is append-only, like the audit trail: who changed what, and when, is never rewritten.
CREATE OR REPLACE FUNCTION relief_reject_emergency_event_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'emergency_status_event is append-only (% blocked)', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER emergency_status_event_no_change BEFORE UPDATE OR DELETE ON emergency_status_event
  FOR EACH ROW EXECUTE FUNCTION relief_reject_emergency_event_change();
--> statement-breakpoint
CREATE TRIGGER emergency_status_event_no_truncate BEFORE TRUNCATE ON emergency_status_event
  FOR EACH STATEMENT EXECUTE FUNCTION relief_reject_emergency_event_change();
--> statement-breakpoint
-- Safe deletion: an SOS, its assignments and its media rows are never deleted. Cancelling is a status,
-- and retention removes personal details and media objects in place (services/retention.ts).
CREATE OR REPLACE FUNCTION relief_reject_emergency_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted (cancel or redact instead)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER emergency_no_delete BEFORE DELETE ON emergency
  FOR EACH ROW EXECUTE FUNCTION relief_reject_emergency_delete();
--> statement-breakpoint
CREATE TRIGGER emergency_assignment_no_delete BEFORE DELETE ON emergency_assignment
  FOR EACH ROW EXECUTE FUNCTION relief_reject_emergency_delete();
--> statement-breakpoint
CREATE TRIGGER emergency_media_no_delete BEFORE DELETE ON emergency_media
  FOR EACH ROW EXECUTE FUNCTION relief_reject_emergency_delete();
--> statement-breakpoint
-- Default SOS configuration (System Administrators change it in the dashboard).
INSERT INTO emergency_setting (id, sos_enabled, escalate_after_minutes, share_reporter_phone, max_open_per_reporter)
VALUES (1, true, 10, true, 3)
ON CONFLICT (id) DO NOTHING;