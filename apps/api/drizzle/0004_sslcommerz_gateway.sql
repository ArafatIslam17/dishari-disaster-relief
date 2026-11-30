ALTER TABLE "donation" ADD COLUMN "gateway_val_id" varchar(64);--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "gateway_bank_tran_id" varchar(80);--> statement-breakpoint
ALTER TABLE "donation" ADD COLUMN "gateway_card_type" varchar(60);