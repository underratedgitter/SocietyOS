import {
  Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Patch,
  Post, Put, Query, Res, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { FlatScopeGuard } from '../auth/flat-scope.guard';
import { JwtAuthGuard, JwtUser } from '../auth/jwt-auth.guard';
import { RequireRoles } from '../auth/require-roles.decorator';
import { SocietyScopeGuard } from '../auth/society-scope.guard';
import { IdempotencyService } from '../visitors/idempotency.service';
import { communityCreateKey } from './community-writes';
import { ExpensesService } from './expenses.service';
import {
  CreateExpenseDto, CreatePollDto, ExpenseMonthDto, ListCommunityQueryDto, ListExpensesQueryDto,
  PutPollVoteDto,
} from './polls-expenses.dto';
import { PollsService } from './polls.service';

@ApiTags('community')
@ApiBearerAuth()
@Controller('societies/:societyId')
@UseGuards(JwtAuthGuard, SocietyScopeGuard)
export class PollsExpensesController {
  constructor(
    private readonly polls: PollsService,
    private readonly expenses: ExpensesService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get('polls')
  @RequireRoles('SOCIETY_ADMIN')
  listPolls(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Query() query: ListCommunityQueryDto,
  ) {
    return this.polls.listAdmin(user.sub, societyId, query);
  }

  @Post('polls')
  @RequireRoles('SOCIETY_ADMIN')
  createPoll(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Body() dto: CreatePollDto,
    @Headers('idempotency-key') header?: string,
  ) {
    const key = communityCreateKey(this.idempotency, 'polls', { userId: user.sub, societyId }, dto, header);
    return this.polls.create(user.sub, societyId, dto, key);
  }

  @Patch('polls/:pollId/close')
  @RequireRoles('SOCIETY_ADMIN')
  closePoll(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Param('pollId', ParseUUIDPipe) pollId: string,
  ) {
    return this.polls.close(user.sub, societyId, pollId);
  }

  @Delete('polls/:pollId')
  @RequireRoles('SOCIETY_ADMIN')
  @HttpCode(204)
  deletePoll(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Param('pollId', ParseUUIDPipe) pollId: string,
  ) {
    return this.polls.delete(user.sub, societyId, pollId);
  }

  @Get('flats/:flatId/polls')
  @UseGuards(FlatScopeGuard)
  @RequireRoles('RESIDENT')
  listResidentPolls(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Param('flatId') flatId: string,
    @Query() query: ListCommunityQueryDto,
  ) {
    return this.polls.listResident(user.sub, societyId, flatId, query);
  }

  @Put('flats/:flatId/polls/:pollId/vote')
  @UseGuards(FlatScopeGuard)
  @RequireRoles('RESIDENT')
  vote(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Param('flatId') flatId: string,
    @Param('pollId', ParseUUIDPipe) pollId: string,
    @Body() dto: PutPollVoteDto,
  ) {
    return this.polls.vote(user.sub, societyId, flatId, pollId, dto);
  }

  @Get('expenses')
  @RequireRoles('SOCIETY_ADMIN')
  listExpenses(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Query() query: ListExpensesQueryDto,
  ) {
    return this.expenses.list(user.sub, societyId, query);
  }

  @Post('expenses')
  @RequireRoles('SOCIETY_ADMIN')
  createExpense(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Body() dto: CreateExpenseDto,
    @Headers('idempotency-key') header?: string,
  ) {
    const key = communityCreateKey(this.idempotency, 'expenses', { userId: user.sub, societyId }, dto, header);
    return this.expenses.create(user.sub, societyId, dto, key);
  }

  @Get('expenses/summary')
  @RequireRoles('SOCIETY_ADMIN', 'RESIDENT')
  expenseSummary(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Query() { month }: ExpenseMonthDto,
  ) {
    return this.expenses.summary(user.sub, societyId, month);
  }

  @Get('expenses/export')
  @RequireRoles('SOCIETY_ADMIN')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportExpenses(
    @CurrentUser() user: JwtUser,
    @Param('societyId') societyId: string,
    @Query() { month }: ExpenseMonthDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const csv = await this.expenses.csv(user.sub, societyId, month);
    response.attachment(`expenses-${month}.csv`);
    return csv;
  }
}
