ALTER TABLE "filament_spools" ADD COLUMN "code" text;--> statement-breakpoint
ALTER TABLE "filament_spools" ADD COLUMN "barcode" text;--> statement-breakpoint
CREATE UNIQUE INDEX "filament_spools_code_idx" ON "filament_spools" USING btree ("code");--> statement-breakpoint
CREATE INDEX "filament_spools_barcode_idx" ON "filament_spools" USING btree ("barcode");