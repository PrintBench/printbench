-- Makes every Bambu printer in use an ordinary entry in the printer list, and
-- links what has been queued and printed to that list.
--
-- One already added by hand under the same name is the same printer.
UPDATE "print_hosts" SET
	"bambu_serial" = "cloud"."serial",
	"manufacturer" = 'Bambu Lab',
	"model" = "cloud"."model"
FROM (
	SELECT "serial", regexp_replace("model", '^Bambu Lab ', '', 'i') AS "model", lower(btrim("name")) AS "key", count(*) OVER (PARTITION BY lower(btrim("name"))) AS "named"
	FROM "bambu_cloud_printers"
	WHERE "selected"
) AS "cloud"
WHERE "cloud"."named" = 1
	AND lower(btrim("print_hosts"."name")) = "cloud"."key"
	AND (SELECT count(*) FROM "print_hosts" AS "same" WHERE lower(btrim("same"."name")) = "cloud"."key") = 1;
--> statement-breakpoint
-- The rest are added: those shown on the Dashboard, and any a request was given
-- to before it was hidden. Bambu lets two printers share a name, so later ones
-- are numbered, as is one whose name is already in the list.
INSERT INTO "print_hosts" ("name", "manufacturer", "model", "bambu_serial")
SELECT
	CASE WHEN "position" + "taken" > 1 THEN "name" || ' ' || ("position" + "taken") ELSE "name" END,
	-- Bambu calls it a "Bambu Lab A1 mini"; the maker has a column of its own here.
	'Bambu Lab', regexp_replace("model", '^Bambu Lab ', '', 'i'), "serial"
FROM (
	SELECT "cloud".*,
		row_number() OVER (PARTITION BY lower(btrim("cloud"."name")) ORDER BY "cloud"."serial") AS "position",
		(SELECT count(*) FROM "print_hosts" AS "same" WHERE lower(btrim("same"."name")) = lower(btrim("cloud"."name"))) AS "taken"
	FROM "bambu_cloud_printers" AS "cloud"
	WHERE ("cloud"."selected" OR EXISTS (
			SELECT 1 FROM "print_requests" WHERE "print_requests"."bambu_printer_id" = "cloud"."id"))
		AND NOT EXISTS (
			SELECT 1 FROM "print_hosts" AS "linked" WHERE "linked"."bambu_serial" = "cloud"."serial")
) AS "missing";
--> statement-breakpoint
-- The old column is cleared at the same time: a request may not have both.
UPDATE "print_requests" SET "print_host_id" = "print_hosts"."id", "bambu_printer_id" = NULL
FROM "bambu_cloud_printers", "print_hosts"
WHERE "print_requests"."bambu_printer_id" = "bambu_cloud_printers"."id"
	AND "print_hosts"."bambu_serial" = "bambu_cloud_printers"."serial";
--> statement-breakpoint
-- Past prints only have a typed name. It is taken to mean a printer when exactly
-- one is called that.
UPDATE "print_runs" SET "print_host_id" = "named"."id"
FROM (
	SELECT lower(btrim("name")) AS "key", (array_agg("id"))[1] AS "id"
	FROM "print_hosts"
	GROUP BY lower(btrim("name"))
	HAVING count(*) = 1
) AS "named"
WHERE lower(btrim("print_runs"."printer_name")) = "named"."key";
