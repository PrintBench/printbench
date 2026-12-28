ALTER TABLE "print_requests" DROP CONSTRAINT "print_requests_one_printer";--> statement-breakpoint
ALTER TABLE "print_requests" DROP CONSTRAINT "print_requests_bambu_printer_id_bambu_cloud_printers_id_fk";
--> statement-breakpoint
ALTER TABLE "print_requests" DROP COLUMN "bambu_printer_id";