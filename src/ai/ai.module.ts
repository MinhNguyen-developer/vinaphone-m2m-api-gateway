import { Module } from '@nestjs/common';
import { GroupsModule } from '../groups/groups.module';
import { SimCodesModule } from '../sim-codes/sim-codes.module';
import { SimsModule } from '../sims/sims.module';
import { AiController } from './ai.controller';
import { AiQueryService } from './ai-query.service';
import { AiResourceResolverService } from './ai-resource-resolver.service';
import { AiDomainService } from './ai-domain.service';
import { AiActionsService } from './ai-actions.service';
import { AiAgentService } from './ai-agent.service';
import { AiConversationsService } from './ai-conversations.service';
import { AiLimits } from './ai-limits';
import { AiImportsService } from './ai-imports.service';
import { AiCleanupScheduler } from './ai-cleanup.scheduler';
@Module({
  imports: [GroupsModule, SimCodesModule, SimsModule],
  controllers: [AiController],
  providers: [
    AiDomainService,
    AiQueryService,
    AiResourceResolverService,
    AiActionsService,
    AiAgentService,
    AiConversationsService,
    AiLimits,
    AiImportsService,
    AiCleanupScheduler,
  ],
})
export class AiModule {}
