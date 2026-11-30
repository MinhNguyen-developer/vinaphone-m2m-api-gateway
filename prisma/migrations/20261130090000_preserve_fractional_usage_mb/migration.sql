-- Widen integer MB counters without rescaling existing values.
-- Keep JSON numeric values compatible with existing API/dashboard consumers.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE "sims" ALTER COLUMN "used_mb" TYPE DOUBLE PRECISION USING "used_mb"::DOUBLE PRECISION;
ALTER TABLE "usage_history" ALTER COLUMN "used_mb" TYPE DOUBLE PRECISION USING "used_mb"::DOUBLE PRECISION;
ALTER TABLE "master_sims" ALTER COLUMN "used_mb" TYPE DOUBLE PRECISION USING "used_mb"::DOUBLE PRECISION;
ALTER TABLE "monthly_data_usage" ALTER COLUMN "data_used_mb" TYPE DOUBLE PRECISION USING "data_used_mb"::DOUBLE PRECISION;
COMMIT;
