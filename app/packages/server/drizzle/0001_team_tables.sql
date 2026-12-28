ALTER TABLE "tables"
  ADD COLUMN "capacity" integer NOT NULL DEFAULT 2,
  ADD COLUMN "revision" integer NOT NULL DEFAULT 0,
  ADD COLUMN "rematch_locked" boolean NOT NULL DEFAULT false,
  ADD COLUMN "first_seat" varchar(2) NOT NULL DEFAULT 'p0',
  ADD CONSTRAINT "tables_capacity_check" CHECK ("capacity" IN (2, 4, 6));
--> statement-breakpoint
ALTER TABLE "table_seats" ADD COLUMN "reserved_until" timestamp with time zone;
