import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AiConversationsService } from './ai-conversations.service';
@Injectable()
export class AiCleanupScheduler {
  private running = false;
  private readonly logger = new Logger(AiCleanupScheduler.name);
  constructor(private readonly conversations: AiConversationsService) {}
  @Cron(CronExpression.EVERY_HOUR)
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      const deleted = await this.conversations.cleanupInactive();
      this.logger.log(JSON.stringify({ event: 'ai_cleanup', deleted }));
    } catch {
      this.logger.error('AI cleanup failed; next hourly tick will retry');
    } finally {
      this.running = false;
    }
  }
}
