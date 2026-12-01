-- Additive: no business rows or Vinaphone source fields are changed.
CREATE TABLE "ai_conversations" (
  "id" UUID NOT NULL, "account_id" UUID NOT NULL,
  "title" VARCHAR(100) NOT NULL DEFAULT 'Hội thoại mới',
  "active_turn_id" UUID, "lease_expires_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ai_conversations_account_id_id_key" ON "ai_conversations"("account_id", "id");
CREATE INDEX "ai_conversations_account_id_updated_at_idx" ON "ai_conversations"("account_id", "updated_at");
CREATE TABLE "ai_messages" (
  "id" UUID NOT NULL, "account_id" UUID NOT NULL, "conversation_id" UUID NOT NULL,
  "request_id" UUID NOT NULL, "role" VARCHAR(20) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'completed', "content" TEXT NOT NULL,
  "payload" JSONB, "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ai_messages_account_id_conversation_id_request_id_role_key" ON "ai_messages"("account_id", "conversation_id", "request_id", "role");
CREATE UNIQUE INDEX "ai_messages_account_id_conversation_id_id_key" ON "ai_messages"("account_id", "conversation_id", "id");
CREATE INDEX "ai_messages_account_id_conversation_id_created_at_id_idx" ON "ai_messages"("account_id", "conversation_id", "created_at", "id");
CREATE TABLE "ai_actions" (
  "id" UUID NOT NULL, "account_id" UUID NOT NULL, "conversation_id" UUID NOT NULL,
  "source_message_id" UUID NOT NULL, "operation" VARCHAR(50) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending', "command" JSONB NOT NULL,
  "preview" JSONB NOT NULL, "snapshot" VARCHAR(64) NOT NULL, "result" JSONB,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ai_actions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ai_actions_account_id_source_message_id_key" ON "ai_actions"("account_id", "source_message_id");
CREATE INDEX "ai_actions_account_id_conversation_id_created_at_idx" ON "ai_actions"("account_id", "conversation_id", "created_at");
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_account_id_conversation_id_fkey" FOREIGN KEY ("account_id", "conversation_id") REFERENCES "ai_conversations"("account_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_actions" ADD CONSTRAINT "ai_actions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_actions" ADD CONSTRAINT "ai_actions_account_id_conversation_id_fkey" FOREIGN KEY ("account_id", "conversation_id") REFERENCES "ai_conversations"("account_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_actions" ADD CONSTRAINT "ai_actions_account_id_conversation_id_source_message_id_fkey" FOREIGN KEY ("account_id", "conversation_id", "source_message_id") REFERENCES "ai_messages"("account_id", "conversation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
