-- Older databases retained NOT NULL when the sync state table only stored
-- successful completions. A new/running/failed job may have no successful sync.
-- Align that legacy constraint with the existing optional Prisma field without
-- inventing completion times or changing any stored timestamps.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "sync_job_states"
  ALTER COLUMN "last_synced_at" DROP NOT NULL;
COMMIT;
