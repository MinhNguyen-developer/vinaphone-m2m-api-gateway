import {
  Body,
  Controller,
  Get,
  HttpCode,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  Sse,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { from, interval, map, merge, Observable } from 'rxjs';
import { SyncRunsService } from './sync-runs.service';
import { StartSyncRunDto } from './dto/start-sync-run.dto';
import {
  QuerySyncIssuesDto,
  QuerySyncRunsDto,
} from './dto/query-sync-runs.dto';
type Req = { user: { accountId: string } };

@ApiTags('Sync runs')
@ApiBearerAuth()
@Controller('sync/runs')
export class SyncRunsController {
  constructor(private readonly runs: SyncRunsService) {}
  @Post()
  @HttpCode(202)
  start(@Request() req: Req, @Body() body: StartSyncRunDto) {
    return this.runs.start(req.user.accountId, body);
  }
  @Get()
  list(@Request() req: Req, @Query() query: QuerySyncRunsDto) {
    return this.runs.list(req.user.accountId, query);
  }
  @Sse('events')
  events(@Request() req: Req): Observable<MessageEvent> {
    const accountId = req.user.accountId;
    // Subscribe live while the initial DB snapshot loads; revisions arbitrate order.
    return merge(
      this.runs
        .watch(accountId)
        .pipe(map((event) => ({ type: event.type, data: event }))),
      from(this.runs.latest(accountId)).pipe(
        map((run) => ({ type: 'sync-run', data: { type: 'sync-run', run } })),
      ),
      interval(15000).pipe(map(() => ({ type: 'ping', data: 'keepalive' }))),
    );
  }
  @Get(':runId')
  detail(@Request() req: Req, @Param('runId', new ParseUUIDPipe()) id: string) {
    return this.runs.getRun(req.user.accountId, id);
  }
  @Get(':runId/issues')
  issues(
    @Request() req: Req,
    @Param('runId', new ParseUUIDPipe()) id: string,
    @Query() query: QuerySyncIssuesDto,
  ) {
    return this.runs.getIssues(req.user.accountId, id, query);
  }
  @Post(':runId/retry')
  @HttpCode(202)
  retry(@Request() req: Req, @Param('runId', new ParseUUIDPipe()) id: string) {
    return this.runs.retry(req.user.accountId, id);
  }
}
