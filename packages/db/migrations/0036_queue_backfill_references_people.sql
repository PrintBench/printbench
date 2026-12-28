-- Gives requests that already exist their reference and their person.
--
-- Adding the serial column numbered them in whatever order Postgres stored
-- them. PB-001 should be the oldest request, so they are renumbered here. The
-- set of numbers is the same, 1 to n, so the sequence is already in the right
-- place. Going through negatives keeps the unique index satisfied half way.
UPDATE "print_requests" SET "number" = -"ordered"."position"
FROM (
	SELECT "id", row_number() OVER (ORDER BY "created_at", "id") AS "position"
	FROM "print_requests"
) AS "ordered"
WHERE "print_requests"."id" = "ordered"."id";
--> statement-breakpoint
UPDATE "print_requests" SET "number" = -"number";
--> statement-breakpoint
-- Everyone named so far. The most recent spelling of a name wins.
INSERT INTO "requesters" ("name", "created_at")
SELECT DISTINCT ON (lower(btrim("requested_by")))
	btrim("requested_by"),
	min("created_at") OVER (PARTITION BY lower(btrim("requested_by")))
FROM "print_requests"
WHERE btrim("requested_by") <> ''
ORDER BY lower(btrim("requested_by")), "created_at" DESC;
--> statement-breakpoint
UPDATE "print_requests" SET "requester_id" = "requesters"."id"
FROM "requesters"
WHERE lower(btrim("print_requests"."requested_by")) = lower("requesters"."name");
