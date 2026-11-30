-- CreateTable
CREATE TABLE "sync_runs" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "source" VARCHAR(12) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "jobs" JSONB NOT NULL,
    "scope" JSONB NOT NULL,
    "month" CHAR(7) NOT NULL,
    "details" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "retry_of_run_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_run_issues" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "step_id" VARCHAR(30) NOT NULL,
    "operation" VARCHAR(120) NOT NULL,
    "target_key" VARCHAR(256) NOT NULL,
    "target" JSONB NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "message" TEXT NOT NULL,
    "http_status" INTEGER,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "status" VARCHAR(20) NOT NULL,
    "retryable" BOOLEAN NOT NULL DEFAULT false,
    "retry_at" TIMESTAMPTZ(3),
    "first_occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "sync_run_issues_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sync_runs_account_id_created_at_id_idx" ON "sync_runs"("account_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "sync_runs_account_id_status_created_at_idx" ON "sync_runs"("account_id", "status", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "sync_runs_account_id_id_key" ON "sync_runs"("account_id", "id");

-- CreateIndex
CREATE INDEX "sync_run_issues_account_id_run_id_step_id_status_idx" ON "sync_run_issues"("account_id", "run_id", "step_id", "status");

-- CreateIndex
CREATE INDEX "sync_run_issues_account_id_retry_at_idx" ON "sync_run_issues"("account_id", "retry_at");

-- CreateIndex
CREATE UNIQUE INDEX "sync_run_issues_account_id_run_id_step_id_operation_target__key" ON "sync_run_issues"("account_id", "run_id", "step_id", "operation", "target_key");

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_account_id_retry_of_run_id_fkey" FOREIGN KEY ("account_id", "retry_of_run_id") REFERENCES "sync_runs"("account_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sync_run_issues" ADD CONSTRAINT "sync_run_issues_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_run_issues" ADD CONSTRAINT "sync_run_issues_account_id_run_id_fkey" FOREIGN KEY ("account_id", "run_id") REFERENCES "sync_runs"("account_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

