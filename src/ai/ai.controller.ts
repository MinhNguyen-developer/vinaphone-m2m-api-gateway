import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Delete,
  Patch,
  Res,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { isAiDebugEnvironment, streamAiTurn } from './ai-stream';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AiConversationsService } from './ai-conversations.service';
import { AiActionsService } from './ai-actions.service';
import {
  AiMessageDto,
  AiPageDto,
  AiResultPageDto,
  AiArchiveDto,
  AiConversationPageDto,
} from './dto/ai-request.dto';
import { AiImportsService } from './ai-imports.service';
@ApiTags('ai')
@ApiBearerAuth()
@Controller('ai')
export class AiController {
  constructor(
    private readonly conversations: AiConversationsService,
    private readonly actions: AiActionsService,
    private readonly imports: AiImportsService,
    private readonly config: ConfigService,
  ) {}
  @Post('conversations') create() {
    return this.conversations.create();
  }
  @Get('conversations') list(@Query() query: AiConversationPageDto) {
    return this.conversations.list(query.page, query.pageSize, query.archived);
  }
  @Get('conversations/:id') get(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: AiPageDto,
  ) {
    return this.conversations.get(id, query.page, query.pageSize);
  }
  @Post('conversations/:id/messages') send(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AiMessageDto,
  ) {
    return this.conversations.send(
      id,
      dto.requestId,
      dto.content,
      dto.importId,
      undefined,
      dto.selection,
    );
  }
  @Get('conversations/:id/messages/:messageId/results/:resultId')
  @UseGuards(ThrottlerGuard)
  result(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Param('resultId', new ParseUUIDPipe()) resultId: string,
    @Query() query: AiResultPageDto,
  ) {
    return this.conversations.readResult(
      id,
      messageId,
      resultId,
      query.page,
      query.pageSize,
    );
  }
  @Patch('conversations/:id') archive(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AiArchiveDto,
  ) {
    return this.conversations.archive(id, dto.archived);
  }
  @Post('conversations/:id/messages/stream')
  @HttpCode(200)
  stream(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AiMessageDto,
    @Res() response: Response,
  ) {
    return streamAiTurn(
      response,
      id,
      dto.requestId,
      isAiDebugEnvironment(this.config.get<string>('appEnv') ?? ''),
      (emit) =>
        this.conversations.send(
          id,
          dto.requestId,
          dto.content,
          dto.importId,
          emit,
          dto.selection,
        ),
    );
  }
  @Delete('conversations/:id') remove(
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.conversations.remove(id);
  }
  @Post('conversations/:id/imports') import(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() value: unknown,
  ) {
    return this.imports.create(id, value);
  }
  @Get('conversations/:id/imports') listImports(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: AiPageDto,
  ) {
    return this.imports.list(id, query.page, query.pageSize);
  }
  @Get('actions/:id') action(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: AiPageDto,
  ) {
    return this.actions.get(id, query.page, query.pageSize);
  }
  @Post('actions/:id/confirm') confirm(
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actions.confirm(id);
  }
  @Post('actions/:id/cancel') cancel(
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actions.cancel(id);
  }
  @Post('actions/:id/export') export(
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actions.export(id);
  }
}
