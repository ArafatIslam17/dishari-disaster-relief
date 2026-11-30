CREATE TABLE "ledger_entry" (
	"ledger_entry_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ledger_entry_ledger_entry_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ledger_txn_id" uuid NOT NULL,
	"operation_id" uuid,
	"account" varchar(24) NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entry_nonzero_ck" CHECK ("ledger_entry"."amount_paisa" <> 0),
	CONSTRAINT "ledger_entry_account_ck" CHECK ("ledger_entry"."account" in ('donations_received','incoming_unsettled','available','reserved','paid_out','refunded','reversed','fees'))
);
--> statement-breakpoint
CREATE TABLE "ledger_txn" (
	"ledger_txn_id" uuid PRIMARY KEY NOT NULL,
	"idempotency_key" varchar(120) NOT NULL,
	"kind" varchar(30) NOT NULL,
	"operation_id" uuid,
	"donation_id" uuid,
	"withdrawal_id" uuid,
	"settlement_id" uuid,
	"actor_user_id" uuid,
	"external_ref" varchar(120),
	"memo" varchar(200),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_txn_kind_ck" CHECK ("ledger_txn"."kind" in ('donation_verified','donation_settled','donation_refunded','donation_reversed','withdrawal_reserved','withdrawal_released','payout_succeeded','payout_reversed'))
);
--> statement-breakpoint
CREATE TABLE "payout_attempt" (
	"payout_attempt_id" uuid PRIMARY KEY NOT NULL,
	"withdrawal_id" uuid NOT NULL,
	"provider" varchar(30) NOT NULL,
	"mode" varchar(10) NOT NULL,
	"action" varchar(12) NOT NULL,
	"outcome" varchar(20) NOT NULL,
	"provider_ref" varchar(120),
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_attempt_mode_ck" CHECK ("payout_attempt"."mode" in ('sandbox','live'))
);
--> statement-breakpoint
CREATE TABLE "payout_destination" (
	"destination_id" uuid PRIMARY KEY NOT NULL,
	"operation_id" uuid,
	"kind" varchar(12) NOT NULL,
	"label" varchar(80) NOT NULL,
	"account_holder" varchar(100) NOT NULL,
	"account_number_enc" text NOT NULL,
	"account_last4" varchar(4) NOT NULL,
	"bank_name" varchar(100),
	"branch" varchar(100),
	"routing_number" varchar(12),
	"account_type" varchar(20),
	"mfs_provider" varchar(10),
	"verification_status" varchar(12) DEFAULT 'unverified' NOT NULL,
	"status" varchar(10) DEFAULT 'active' NOT NULL,
	"created_by" uuid NOT NULL,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_destination_kind_ck" CHECK ("payout_destination"."kind" in ('own_bank','other_bank','mfs')),
	CONSTRAINT "payout_destination_mfs_ck" CHECK (("payout_destination"."kind" = 'mfs') = ("payout_destination"."mfs_provider" is not null)),
	CONSTRAINT "payout_destination_provider_ck" CHECK ("payout_destination"."mfs_provider" is null or "payout_destination"."mfs_provider" in ('bkash','nagad','rocket')),
	CONSTRAINT "payout_destination_bank_ck" CHECK ("payout_destination"."kind" = 'mfs' or "payout_destination"."bank_name" is not null),
	CONSTRAINT "payout_destination_verify_ck" CHECK ("payout_destination"."verification_status" in ('unverified','verified','rejected')),
	CONSTRAINT "payout_destination_status_ck" CHECK ("payout_destination"."status" in ('active','disabled')),
	CONSTRAINT "payout_destination_checker_ck" CHECK ("payout_destination"."verified_by" is null or "payout_destination"."verified_by" <> "payout_destination"."created_by")
);
--> statement-breakpoint
CREATE TABLE "settlement_batch" (
	"settlement_id" uuid PRIMARY KEY NOT NULL,
	"operation_id" uuid,
	"reference" varchar(80) NOT NULL,
	"settled_on" date NOT NULL,
	"donation_count" integer NOT NULL,
	"total_paisa" bigint NOT NULL,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_total_ck" CHECK ("settlement_batch"."total_paisa" > 0 and "settlement_batch"."donation_count" > 0)
);
--> statement-breakpoint
CREATE TABLE "withdrawal_event" (
	"withdrawal_event_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "withdrawal_event_withdrawal_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"withdrawal_id" uuid NOT NULL,
	"from_status" varchar(22),
	"to_status" varchar(22) NOT NULL,
	"actor_user_id" uuid,
	"note" varchar(200),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawal_request" (
	"withdrawal_id" uuid PRIMARY KEY NOT NULL,
	"idempotency_key" varchar(64) NOT NULL,
	"operation_id" uuid,
	"destination_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"fee_paisa" bigint DEFAULT 0 NOT NULL,
	"purpose" varchar(200) NOT NULL,
	"reference_note" varchar(200),
	"status" varchar(22) NOT NULL,
	"requires_approval" boolean NOT NULL,
	"created_by" uuid NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"rejected_by" uuid,
	"rejection_reason" varchar(200),
	"executed_by" uuid,
	"executed_at" timestamp with time zone,
	"provider" varchar(30),
	"provider_mode" varchar(10),
	"provider_ref" varchar(120),
	"failure_reason" varchar(200),
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "withdrawal_amount_ck" CHECK ("withdrawal_request"."amount_paisa" > 0 and "withdrawal_request"."fee_paisa" >= 0),
	CONSTRAINT "withdrawal_status_ck" CHECK ("withdrawal_request"."status" in ('draft','pending_approval','approved','processing','pending_confirmation','successful','failed','rejected','cancelled','reversed')),
	CONSTRAINT "withdrawal_checker_ck" CHECK ("withdrawal_request"."approved_by" is null or "withdrawal_request"."approved_by" <> "withdrawal_request"."created_by")
);
--> statement-breakpoint
ALTER TABLE "donation" DROP CONSTRAINT "donation_status_ck";--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "settlement_id" uuid;--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "reversal_ref" varchar(80);--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_ledger_txn_id_ledger_txn_ledger_txn_id_fk" FOREIGN KEY ("ledger_txn_id") REFERENCES "public"."ledger_txn"("ledger_txn_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_txn" ADD CONSTRAINT "ledger_txn_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_txn" ADD CONSTRAINT "ledger_txn_donation_id_donation_donation_id_fk" FOREIGN KEY ("donation_id") REFERENCES "public"."donation"("donation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_txn" ADD CONSTRAINT "ledger_txn_withdrawal_id_withdrawal_request_withdrawal_id_fk" FOREIGN KEY ("withdrawal_id") REFERENCES "public"."withdrawal_request"("withdrawal_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_txn" ADD CONSTRAINT "ledger_txn_settlement_id_settlement_batch_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement_batch"("settlement_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_attempt" ADD CONSTRAINT "payout_attempt_withdrawal_id_withdrawal_request_withdrawal_id_fk" FOREIGN KEY ("withdrawal_id") REFERENCES "public"."withdrawal_request"("withdrawal_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_destination" ADD CONSTRAINT "payout_destination_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_destination" ADD CONSTRAINT "payout_destination_created_by_app_user_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_destination" ADD CONSTRAINT "payout_destination_verified_by_app_user_user_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_batch" ADD CONSTRAINT "settlement_batch_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_batch" ADD CONSTRAINT "settlement_batch_recorded_by_app_user_user_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_event" ADD CONSTRAINT "withdrawal_event_withdrawal_id_withdrawal_request_withdrawal_id_fk" FOREIGN KEY ("withdrawal_id") REFERENCES "public"."withdrawal_request"("withdrawal_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_operation_id_operation_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_destination_id_payout_destination_destination_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."payout_destination"("destination_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_created_by_app_user_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_approved_by_app_user_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_rejected_by_app_user_user_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_executed_by_app_user_user_id_fk" FOREIGN KEY ("executed_by") REFERENCES "public"."app_user"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_entry_scope_idx" ON "ledger_entry" USING btree ("operation_id","account");--> statement-breakpoint
CREATE INDEX "ledger_entry_txn_idx" ON "ledger_entry" USING btree ("ledger_txn_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_txn_idem_uq" ON "ledger_txn" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "ledger_txn_scope_idx" ON "ledger_txn" USING btree ("operation_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_txn_donation_idx" ON "ledger_txn" USING btree ("donation_id");--> statement-breakpoint
CREATE INDEX "ledger_txn_withdrawal_idx" ON "ledger_txn" USING btree ("withdrawal_id");--> statement-breakpoint
CREATE INDEX "payout_attempt_idx" ON "payout_attempt" USING btree ("withdrawal_id","created_at");--> statement-breakpoint
CREATE INDEX "payout_destination_scope_idx" ON "payout_destination" USING btree ("operation_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_reference_uq" ON "settlement_batch" USING btree ("reference");--> statement-breakpoint
CREATE INDEX "withdrawal_event_idx" ON "withdrawal_event" USING btree ("withdrawal_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawal_idem_uq" ON "withdrawal_request" USING btree ("created_by","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawal_provider_ref_uq" ON "withdrawal_request" USING btree ("provider","provider_ref");--> statement-breakpoint
CREATE INDEX "withdrawal_scope_idx" ON "withdrawal_request" USING btree ("operation_id","status","created_at");--> statement-breakpoint
ALTER TABLE "donation" ADD CONSTRAINT "donation_settlement_id_settlement_batch_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement_batch"("settlement_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "donation_scope_idx" ON "donation" USING btree ("operation_id","status","created_at");--> statement-breakpoint
ALTER TABLE "donation" ADD CONSTRAINT "donation_status_ck" CHECK ("donation"."status" in ('pending','completed','failed','cancelled','refunded','reversed'));--> statement-breakpoint
-- ---------- hand-written integrity rules (not expressible in the Drizzle schema) ----------
-- The financial ledger, settlement batches and withdrawal history are append-only: no UPDATE,
-- DELETE or TRUNCATE, not even by the application role (same guard as audit_log, 0002).
CREATE OR REPLACE FUNCTION relief_reject_finance_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% blocked)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER ledger_txn_no_change BEFORE UPDATE OR DELETE ON ledger_txn FOR EACH ROW EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER ledger_txn_no_truncate BEFORE TRUNCATE ON ledger_txn FOR EACH STATEMENT EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER ledger_entry_no_change BEFORE UPDATE OR DELETE ON ledger_entry FOR EACH ROW EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER ledger_entry_no_truncate BEFORE TRUNCATE ON ledger_entry FOR EACH STATEMENT EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER settlement_batch_no_change BEFORE UPDATE OR DELETE ON settlement_batch FOR EACH ROW EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER withdrawal_event_no_change BEFORE UPDATE OR DELETE ON withdrawal_event FOR EACH ROW EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
CREATE TRIGGER payout_attempt_no_change BEFORE UPDATE OR DELETE ON payout_attempt FOR EACH ROW EXECUTE FUNCTION relief_reject_finance_change();
--> statement-breakpoint
-- Double entry: the lines of every ledger transaction sum to zero, checked at commit.
CREATE OR REPLACE FUNCTION relief_check_ledger_balance() RETURNS trigger AS $$
DECLARE
  total bigint;
BEGIN
  SELECT coalesce(sum(amount_paisa), 0) INTO total FROM ledger_entry WHERE ledger_txn_id = NEW.ledger_txn_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced (% paisa)', NEW.ledger_txn_id, total USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_balanced AFTER INSERT ON ledger_entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION relief_check_ledger_balance();
--> statement-breakpoint
-- Holding accounts never go negative for a fund scope (an operation, or the general fund).
CREATE OR REPLACE FUNCTION relief_check_ledger_holdings() RETURNS trigger AS $$
DECLARE
  bad record;
BEGIN
  SELECT account, sum(amount_paisa) AS bal INTO bad
    FROM ledger_entry
   WHERE operation_id IS NOT DISTINCT FROM NEW.operation_id
     AND account IN ('incoming_unsettled', 'available', 'reserved')
   GROUP BY account
  HAVING sum(amount_paisa) < 0
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger account % would go negative (% paisa)', bad.account, bad.bal USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_holdings AFTER INSERT ON ledger_entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION relief_check_ledger_holdings();
--> statement-breakpoint
-- Backfill: donations SSLCommerz's validation API confirmed before this migration are credited
-- once to "incoming_unsettled" (verified, settlement not yet reconciled). Idempotent through
-- ledger_txn_idem_uq, so a re-run never double-credits. No existing row is changed.
INSERT INTO ledger_txn (ledger_txn_id, idempotency_key, kind, operation_id, donation_id, external_ref, memo, created_at)
SELECT gen_random_uuid(), 'donation:' || d.donation_id || ':verified', 'donation_verified', d.operation_id, d.donation_id,
       d.gateway_val_id, 'Backfill: payment verified before the ledger existed', coalesce(d.completed_at, d.created_at)
  FROM donation d
 WHERE d.status = 'completed'
ON CONFLICT (idempotency_key) DO NOTHING;
--> statement-breakpoint
INSERT INTO ledger_entry (ledger_txn_id, operation_id, account, amount_paisa, created_at)
SELECT t.ledger_txn_id, t.operation_id, x.account, x.amount, t.created_at
  FROM ledger_txn t
  JOIN donation d ON d.donation_id = t.donation_id
 CROSS JOIN LATERAL (VALUES ('donations_received', -(d.amount_bdt::bigint * 100)), ('incoming_unsettled', d.amount_bdt::bigint * 100)) AS x(account, amount)
 WHERE t.kind = 'donation_verified'
   AND NOT EXISTS (SELECT 1 FROM ledger_entry e WHERE e.ledger_txn_id = t.ledger_txn_id);