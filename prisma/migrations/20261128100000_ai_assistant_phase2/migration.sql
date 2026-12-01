-- Expand only: preserve business data and historical AI conversations.
ALTER TABLE "ai_conversations" ADD COLUMN "archived_at" TIMESTAMPTZ(3),
ADD COLUMN "last_activity_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "ai_conversations" c SET "last_activity_at" = GREATEST(c."updated_at", c."created_at",
  (SELECT MAX(m."created_at") FROM "ai_messages" m WHERE m."account_id" = c."account_id" AND m."conversation_id" = c."id"),
  (SELECT MAX(a."updated_at") FROM "ai_actions" a WHERE a."account_id" = c."account_id" AND a."conversation_id" = c."id"));
CREATE INDEX "ai_conversations_retention_idx" ON "ai_conversations" ("account_id", "archived_at", "last_activity_at", "id");
CREATE TABLE "ai_imports" (
  "id" UUID NOT NULL, "account_id" UUID NOT NULL, "conversation_id" UUID NOT NULL,
  "request_id" UUID NOT NULL, "filename" VARCHAR(255) NOT NULL, "sheet" VARCHAR(100) NOT NULL,
  "mapping" JSONB NOT NULL, "rows" JSONB NOT NULL, "row_count" INTEGER NOT NULL,
  "sim_count" INTEGER NOT NULL, "payload_hash" VARCHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_imports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_imports_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ai_imports_account_id_conversation_id_fkey" FOREIGN KEY ("account_id", "conversation_id") REFERENCES "ai_conversations"("account_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ai_imports_request_key" ON "ai_imports"("account_id", "conversation_id", "request_id");
CREATE INDEX "ai_imports_conversation_idx" ON "ai_imports"("account_id", "conversation_id", "created_at", "id");
