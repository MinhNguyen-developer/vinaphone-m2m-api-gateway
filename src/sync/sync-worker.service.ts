import { Injectable, UnauthorizedException } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { AlertsService } from '../alerts/alerts.service';
import { runWithTenant } from '../prisma/tenant-context';
import type {
  AttemptResult,
  SyncExecutionContext,
  SyncStepId,
  SyncTarget,
} from './sync-run.types';
import type {
  QuickSearchSimItem,
  SogItem,
  RatingPlanItem,
  GroupSimItem,
  MemberOfGrItem,
  UsedDataItem,
  VinaphoneMonthlyDataUsageItem,
  VinaphoneDetailPlanResponse,
} from './vinaphone-api.types';
import { bytesToMB } from './usage-units';

type Page<T> = {
  content: T[];
  totalPages?: number;
  totalElements?: number;
  last?: boolean;
};
type SavedSim = {
  id: string;
  phone: string;
  apiPhone: string;
  sog: SogItem | null;
  masterSimCode: string | null;
};
type RunData = {
  accountId: string;
  sims: Map<string, SavedSim>;
  resolvedIdentifiers: Map<string, string>;
  groups: Map<string, string>;
  tokenInvalid: boolean;
};
const simTarget = (phone: string): SyncTarget => ({ kind: 'sim', key: phone });
const scalarText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const apiPhone = (value: unknown) => {
  const raw = scalarText(value).trim();
  return raw.startsWith('0') ? `84${raw.slice(1)}` : raw;
};
const legacyPhoneAlias = (value: string) => {
  const raw = value.trim();
  return raw.startsWith('84') ? `0${raw.slice(2)}` : raw;
};
function parseSog(value: unknown): SogItem | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const candidate: unknown = (parsed as unknown[])[0];
    if (!candidate || typeof candidate !== 'object') return null;
    const first = candidate as Record<string, unknown>;
    if (
      !first ||
      typeof first.id !== 'string' ||
      !first.id ||
      !Object.hasOwn(first, 'msisdn_chu_nhom')
    )
      return null;
    const parent = first.msisdn_chu_nhom;
    if (parent !== null && !/^84\d{8,12}$/.test(apiPhone(parent))) return null;
    return {
      ...first,
      msisdn_chu_nhom: parent === null ? null : Number(apiPhone(parent)),
    } as SogItem;
  } catch {
    return null;
  }
}
function responseStatus(error: unknown): unknown {
  if (!error || typeof error !== 'object' || !('response' in error)) return;
  const response = error.response;
  return response && typeof response === 'object' && 'status' in response
    ? response.status
    : undefined;
}
function validMB(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+(\.\d+)?$/.test(value.trim()))
    return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 100) / 100
    : null;
}
function dateOrNull(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Resource work only; the coordinator owns admission, retries, issues and run lifecycle. */
@Injectable()
export class SyncWorkerService {
  private readonly runs = new Map<string, RunData>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly alerts: AlertsService,
  ) {}

  async executeStep(
    step: SyncStepId,
    ctx: SyncExecutionContext,
  ): Promise<void> {
    await runWithTenant(ctx.accountId, async () => {
      const run = this.getRun(ctx);
      switch (step) {
        case 'ratingPlans':
        case 'groupSims':
          await this.catalog(step, ctx);
          break;
        case 'sims':
          await this.sims(ctx);
          break;
        case 'members':
          await this.members(ctx, run);
          break;
        case 'masterUsage':
          await this.masterUsage(ctx, run);
          break;
        case 'simUsage':
          await this.simUsage(ctx, run);
          break;
        case 'finalize':
          await this.finalize(ctx, run);
          break;
      }
    });
  }

  release(runId: string): void {
    this.runs.delete(runId);
  }

  private getRun(ctx: SyncExecutionContext): RunData {
    let data = this.runs.get(ctx.runId);
    if (data && data.accountId !== ctx.accountId)
      throw new UnauthorizedException();
    if (!data) {
      data = {
        accountId: ctx.accountId,
        sims: new Map(),
        resolvedIdentifiers: new Map(),
        groups: new Map(),
        tokenInvalid: false,
      };
      this.runs.set(ctx.runId, data);
    }
    return data;
  }

  private async month(
    step: SyncStepId,
    ctx: SyncExecutionContext,
    target: SyncTarget,
    count = 1,
  ): Promise<boolean> {
    if (ctx.isMonthCurrent()) return true;
    await ctx.issue(
      step,
      'validate-month',
      target,
      'MONTH_CHANGED',
      'Tháng đã thay đổi; chạy lượt mới để lấy dung lượng tháng hiện tại.',
      count,
    );
    await ctx.advance(step, { skipped: count });
    return false;
  }

  private async request<T>(
    step: SyncStepId,
    ctx: SyncExecutionContext,
    operation: string,
    target: SyncTarget,
    endpoint: string,
    params?: Record<string, unknown>,
    body?: unknown,
    monthly = false,
  ): Promise<AttemptResult<T>> {
    if (
      monthly &&
      !(await this.month(step, ctx, target, target.msisdns?.length || 1))
    )
      return { ok: false };
    const run = this.getRun(ctx);
    if (run.tokenInvalid) {
      await ctx.issue(
        step,
        operation,
        target,
        'TOKEN_EXPIRED',
        'Token Vinaphone không còn hợp lệ; đăng nhập lại.',
        target.msisdns?.length || 1,
      );
      return { ok: false };
    }
    return ctx.attempt(
      step,
      operation,
      target,
      async () => {
        try {
          // Revalidate expiry on each request; tokens never enter run snapshots or global caches.
          const token = await this.auth.getValidVinaphoneToken(ctx.accountId);
          if (!token)
            throw new UnauthorizedException(
              'Token Vinaphone đã hết hạn; đăng nhập lại.',
            );
          const options = {
            headers: { Authorization: `Bearer ${token}` },
            timeout:
              this.config.get<number>(
                endpoint === '/sim-mgmt/dropdown'
                  ? 'vinaphone.timeoutMs'
                  : 'vinaphone.dataTimeoutMs',
              ) ?? (endpoint === '/sim-mgmt/dropdown' ? 10_000 : 120_000),
            ...(params ? { params } : {}),
          };
          const url = `${this.config.get<string>('vinaphone.baseUrl')}${endpoint}`;
          const response =
            body === undefined
              ? await firstValueFrom(this.http.get<T>(url, options))
              : await firstValueFrom(this.http.post<T>(url, body, options));
          return response.data;
        } catch (error) {
          if (
            responseStatus(error) === 401 ||
            error instanceof UnauthorizedException
          )
            run.tokenInvalid = true;
          throw error;
        }
      },
      { kind: 'http', count: target.msisdns?.length || 1, monthly },
    );
  }

  /** Known page bounds let an independent later page proceed after one page exhausts retries. */
  private async pages<T>(
    step: SyncStepId,
    ctx: SyncExecutionContext,
    operation: string,
    endpoint: string,
    params: Record<string, unknown>,
    save: (items: T[], totalElements?: number) => Promise<void>,
    identity: Partial<SyncTarget> = {},
  ): Promise<void> {
    let pageNumber = 0;
    let knownPages: number | undefined;
    while (true) {
      const target: SyncTarget = {
        kind: 'page',
        key: `${operation}:${scalarText(identity.groupId ?? params.keySearch)}:${pageNumber}`,
        endpoint,
        page: pageNumber,
        ...identity,
      };
      const result = await this.request<Page<T>>(
        step,
        ctx,
        operation,
        target,
        endpoint,
        { ...params, page: pageNumber },
        undefined,
        step === 'sims',
      );
      if (!result.ok) {
        if (
          knownPages !== undefined &&
          pageNumber + 1 < knownPages &&
          !this.getRun(ctx).tokenInvalid &&
          (step !== 'sims' || ctx.isMonthCurrent())
        ) {
          pageNumber++;
          continue;
        }
        break;
      }
      const data = result.value;
      if (!Array.isArray(data?.content)) {
        await ctx.issue(
          step,
          operation,
          target,
          'DATA_MISSING',
          'Trang nguồn không có danh sách bản ghi hợp lệ.',
        );
        if (knownPages !== undefined && pageNumber + 1 < knownPages) {
          pageNumber++;
          continue;
        }
        break;
      }
      if (Number.isSafeInteger(data.totalPages) && data.totalPages! > 0)
        knownPages = data.totalPages;
      const totalElements =
        Number.isSafeInteger(data.totalElements) && data.totalElements! >= 0
          ? data.totalElements
          : undefined;
      // Member totals belong to separate group pages; the caller sums groups once.
      if (
        totalElements !== undefined &&
        !params.keySearch &&
        step !== 'members'
      )
        await ctx.advance(step, { total: totalElements });
      await save(data.content, totalElements);
      // A full page is not evidence of end-of-pagination.
      if (
        data.last === true ||
        (knownPages !== undefined && pageNumber + 1 >= knownPages) ||
        (data.content.length === 0 && knownPages === undefined)
      )
        break;
      pageNumber++;
    }
  }

  private async catalog(
    step: 'ratingPlans' | 'groupSims',
    ctx: SyncExecutionContext,
  ): Promise<void> {
    await this.pages<RatingPlanItem | GroupSimItem>(
      step,
      ctx,
      `fetch-${step}`,
      '/sim-mgmt/dropdown',
      {
        size: step === 'ratingPlans' ? 1000 : 20,
        type: step === 'ratingPlans' ? 'ratingPlan' : 'groupSim',
        sort: 'name,asc',
      },
      async (items) => {
        for (const item of items) {
          if (
            !item ||
            !Number.isSafeInteger(item.id) ||
            item.id < 0 ||
            typeof item.name !== 'string' ||
            (step === 'ratingPlans'
              ? typeof (item as RatingPlanItem).code !== 'string'
              : typeof (item as GroupSimItem).groupKey !== 'string')
          ) {
            await ctx.issue(
              step,
              'validate-catalog',
              { kind: 'step', key: step },
              'DATA_MISSING',
              'Bản ghi danh mục thiếu định danh hoặc thông tin bắt buộc.',
            );
            await ctx.advance(step, { processed: 1 });
            continue;
          }
          const target: SyncTarget = {
            kind: 'step',
            key: `${step}:${item.id}`,
            endpoint: step,
          };
          const saved = await ctx.attempt(
            step,
            `persist-${step}`,
            target,
            async () => {
              if (step === 'ratingPlans') {
                const rp = item as RatingPlanItem;
                const data = {
                  name: rp.name,
                  code: rp.code,
                  syncedAt: new Date(),
                };
                return this.prisma.ratingPlan.upsert({
                  where: {
                    accountId_ratingPlanId: {
                      accountId: ctx.accountId,
                      ratingPlanId: rp.id,
                    },
                  },
                  create: {
                    accountId: ctx.accountId,
                    ratingPlanId: rp.id,
                    ...data,
                  },
                  update: data,
                });
              }
              const gr = item as GroupSimItem;
              const data = { name: gr.name, groupKey: gr.groupKey };
              return this.prisma.groupSim.upsert({
                where: {
                  accountId_groupId: {
                    accountId: ctx.accountId,
                    groupId: gr.id,
                  },
                },
                create: { accountId: ctx.accountId, groupId: gr.id, ...data },
                update: data,
              });
            },
            { kind: 'db' },
          );
          await ctx.advance(step, {
            processed: 1,
            ...(saved.ok ? { saved: 1 } : {}),
          });
        }
      },
    );
  }

  private identifiers(ctx: SyncExecutionContext): string[] | null {
    if (ctx.scope.mode === 'all') return null;
    if (ctx.scope.mode === 'selected')
      return [...new Set(ctx.scope.identifiers ?? [])];
    const replaySims = ctx.replaySteps?.some((step) =>
      ['sims', 'members', 'masterUsage', 'simUsage', 'finalize'].includes(step),
    );
    if (replaySims)
      return ctx.scope.identifiers?.length
        ? [...new Set(ctx.scope.identifiers)]
        : null;
    const found = new Set<string>();
    for (const { target } of ctx.retryTargets ?? []) {
      if (target.kind === 'sim' || target.kind === 'identifier') {
        if (['ratingPlans', 'groupSims'].includes(target.endpoint ?? ''))
          continue;
        if (!(target.msisdns?.length || target.identifiers?.length))
          found.add(target.key);
        for (const id of target.msisdns ?? []) found.add(id);
      }
      if (target.kind !== 'group')
        for (const id of target.identifiers ?? []) found.add(id);
    }
    return [...found];
  }

  private async sims(ctx: SyncExecutionContext): Promise<void> {
    const identifiers = this.identifiers(ctx);
    if (identifiers === null) {
      await this.pages<QuickSearchSimItem>(
        'sims',
        ctx,
        'quickSearch',
        '/sim-mgmt/quickSearch',
        { size: 500, sort: 'msisdn,asc', loggable: true, keySearch: '' },
        (items) => this.saveSimPage(ctx, items),
      );
    } else {
      for (const identifier of identifiers)
        await this.searchSim(ctx, identifier);
    }
    if (ctx.jobs.includes('monthlyUsage') && identifiers !== null) {
      // Only verified selected members add their parent; member cache never expands main SIM scope.
      const parents = new Set(
        [...this.getRun(ctx).sims.values()].flatMap((saved) =>
          saved.sog?.msisdn_chu_nhom
            ? [apiPhone(saved.sog.msisdn_chu_nhom)]
            : [],
        ),
      );
      let added = 0;
      for (const parent of parents) {
        if (this.getRun(ctx).sims.has(apiPhone(parent))) continue;
        const before = this.getRun(ctx).sims.size;
        await this.searchSim(ctx, parent);
        if (this.getRun(ctx).sims.size > before) added++;
      }
      if (added)
        await ctx.advance('sims', {
          progress: `Đã bổ sung ${added} SIM chủ làm ngữ cảnh dung lượng tháng.`,
        });
    }
  }

  private async searchSim(
    ctx: SyncExecutionContext,
    identifier: string,
  ): Promise<void> {
    let search = identifier;
    const target: SyncTarget = { kind: 'identifier', key: identifier };
    if (
      !identifier.startsWith('0') &&
      !identifier.startsWith('84') &&
      identifier.length < 15
    ) {
      const local = await ctx.attempt(
        'sims',
        'resolve-identifier',
        target,
        () =>
          this.prisma.sim.findMany({
            where: { accountId: ctx.accountId, internalImsi: identifier },
            select: { phoneNumber: true },
          }),
        { kind: 'db' },
      );
      if (!local.ok) return;
      if (local.value.length !== 1) {
        await ctx.issue(
          'sims',
          'resolve-identifier',
          target,
          'IDENTIFIER_AMBIGUOUS',
          'IMSI nội bộ phải khớp duy nhất một SIM trong tài khoản.',
        );
        return;
      }
      search = local.value[0].phoneNumber;
    }
    const isImsi = /^\d{15}$/.test(search);
    search = isImsi ? search : apiPhone(search);
    const matches = new Map<string, QuickSearchSimItem>();
    await this.pages<QuickSearchSimItem>(
      'sims',
      ctx,
      'quickSearch',
      '/sim-mgmt/quickSearch',
      { size: 500, sort: 'msisdn,asc', loggable: true, keySearch: search },
      async (items) => {
        const exact = items.filter(
          (item) =>
            item &&
            (isImsi
              ? String(item.imsi) === search
              : apiPhone(item.msisdn) === search),
        );
        for (const item of exact) matches.set(apiPhone(item.msisdn), item);
        if (!isImsi) await this.saveSimPage(ctx, exact);
      },
      { identifiers: [identifier] },
    );
    if (!matches.size) {
      await ctx.issue(
        'sims',
        'resolve-identifier',
        target,
        'NOT_FOUND',
        'Không tìm thấy SIM khớp chính xác trong tài khoản Vinaphone.',
      );
      return;
    }
    if (isImsi) {
      if (matches.size !== 1)
        await ctx.issue(
          'sims',
          'resolve-identifier',
          target,
          'IDENTIFIER_AMBIGUOUS',
          'IMSI khớp nhiều SIM; không mở rộng phạm vi đồng bộ.',
        );
      else await this.saveSimPage(ctx, [...matches.values()]);
    }
    if (matches.size === 1) {
      const [resolvedPhone] = matches.keys();
      this.getRun(ctx).resolvedIdentifiers.set(identifier, resolvedPhone);
    }
  }

  private async saveSimPage(
    ctx: SyncExecutionContext,
    pageItems: QuickSearchSimItem[],
  ): Promise<void> {
    const run = this.getRun(ctx);
    const validItems: QuickSearchSimItem[] = [];
    for (const item of pageItems) {
      if (
        !item ||
        !/^84\d{8,12}$/.test(apiPhone(item.msisdn)) ||
        !Number.isSafeInteger(item.status)
      ) {
        await ctx.issue(
          'sims',
          'validate-sim',
          { kind: 'step', key: 'sims' },
          'DATA_MISSING',
          'Bản ghi SIM thiếu định danh hoặc trạng thái hợp lệ.',
        );
        await ctx.advance('sims', { processed: 1 });
      } else validItems.push(item);
    }
    const items = [
      ...new Map(
        validItems.map((item) => [apiPhone(item.msisdn), item]),
      ).values(),
    ].filter((item) => !run.sims.has(apiPhone(item.msisdn)));
    const missing = items.filter((item) => bytesToMB(item.usagedData) === null);
    const fallback = new Map<string, number>();
    for (let index = 0; index < missing.length; index += 200) {
      const batch = missing.slice(index, index + 200);
      const phones = batch.map((item) => apiPhone(item.msisdn));
      const target: SyncTarget = {
        kind: 'sim',
        key: `batch:${createHash('sha256').update(phones.join(',')).digest('hex')}`,
        msisdns: phones,
      };
      const used = await this.request<UsedDataItem[]>(
        'sims',
        ctx,
        'get-data-used',
        target,
        '/sim-mgmt/get-data-used',
        undefined,
        phones.map(Number),
        true,
      );
      if (used.ok && Array.isArray(used.value))
        for (const item of used.value) {
          const value = bytesToMB(item?.usedData);
          if (value !== null && phones.includes(apiPhone(item.msisdn)))
            fallback.set(apiPhone(item.msisdn), value);
        }
    }
    for (const item of items) {
      const phone = apiPhone(item.msisdn);
      const target = simTarget(apiPhone(item.msisdn));
      await ctx.advance('sims', { processed: 1 });
      if (!(await this.month('sims', ctx, target))) continue;
      const usedMB =
        bytesToMB(item.usagedData) ?? fallback.get(apiPhone(item.msisdn));
      if (usedMB === undefined) {
        await ctx.issue(
          'sims',
          'validate-usage',
          target,
          'DATA_MISSING',
          'Không có dung lượng hợp lệ; giữ nguyên SIM và lịch sử đã lưu.',
        );
        continue;
      }
      let sog = parseSog(item.sog);
      if (!sog) {
        const detail = await this.request<{ sog?: string | null }>(
          'sims',
          ctx,
          'fetch-sog',
          target,
          `/sim-mgmt/${apiPhone(item.msisdn)}`,
        );
        if (detail.ok) sog = parseSog(detail.value?.sog);
      }
      if (!(await this.month('sims', ctx, target))) continue;
      const now = new Date();
      const data = {
        usedMB,
        syncedAt: now,
        systemStatus:
          {
            2: 'Đang hoạt động',
            3: 'Khoá 1 chiều',
            4: 'Khoá 2 chiều',
            5: 'Đã hủy',
          }[item.status] ?? String(item.status),
        vinaphoneStatus: item.status,
        ...(item.imsi == null ? {} : { imsi: String(item.imsi) }),
        ...(item.contractCode == null
          ? {}
          : { contractCode: item.contractCode }),
        customerName: item.customerName,
        customerCode: item.customerCode,
        contractInfo: item.contractInfo,
        ...(item.simType == null ? {} : { simType: item.simType }),
        provinceCode: item.provinceCode,
        ratingPlanId: item.ratingPlanId,
        ratingPlanName: item.ratingPlanName,
        groupName: item.groupName,
        contractDate: dateOrNull(item.contractDate),
        vinaphoneActivatedAt: dateOrNull(item.activatedDate),
        ...(sog
          ? {
              sogGroupId: sog.id,
              sogGroupName: sog.ten_goi,
              sogMaGoi: sog.ma_goi,
              sogIsOwner: sog.msisdn_chu_nhom === null,
              sogMaster:
                sog.msisdn_chu_nhom === null
                  ? null
                  : String(sog.msisdn_chu_nhom),
            }
          : {}),
      };
      const saved = await ctx.attempt(
        'sims',
        'persist-sim-history',
        target,
        () =>
          this.prisma.$transaction(async (tx) => {
            if (!ctx.isMonthCurrent())
              throw Object.assign(new Error('Tháng đã thay đổi.'), {
                code: 'MONTH_CHANGED',
              });
            // Provider identities and new rows use 84...; keep an older 0... row
            // attached to its UUID/relations when it is the only existing alias.
            const identities = await tx.sim.findMany({
              where: {
                accountId: ctx.accountId,
                phoneNumber: { in: [phone, legacyPhoneAlias(phone)] },
              },
              select: { phoneNumber: true },
            });
            const storedPhone =
              identities.find((sim) => sim.phoneNumber === phone)
                ?.phoneNumber ??
              identities[0]?.phoneNumber ??
              phone;
            const result = await tx.sim.upsert({
              where: {
                accountId_phoneNumber: {
                  accountId: ctx.accountId,
                  phoneNumber: storedPhone,
                },
              },
              update: data,
              create: {
                accountId: ctx.accountId,
                phoneNumber: storedPhone,
                productCode:
                  item.ratingPlanName ?? String(item.ratingPlanId ?? 'unknown'),
                status: 1,
                createdAt: dateOrNull(item.activatedDate) ?? now,
                ...data,
              },
            });
            if (usedMB > 0)
              await tx.sim.updateMany({
                where: { accountId: ctx.accountId, id: result.id, status: 1 },
                data: { status: 2, firstUsedAt: now },
              });
            await tx.usageHistory.upsert({
              where: {
                accountId_simId_month: {
                  accountId: ctx.accountId,
                  simId: result.id,
                  month: ctx.month,
                },
              },
              create: {
                accountId: ctx.accountId,
                simId: result.id,
                month: ctx.month,
                usedMB,
              },
              update: { usedMB },
            });
            if (!ctx.isMonthCurrent())
              throw Object.assign(new Error('Tháng đã thay đổi.'), {
                code: 'MONTH_CHANGED',
              });
            return result;
          }),
        { kind: 'db', monthly: true },
      );
      if (saved.ok) {
        run.sims.set(phone, {
          id: saved.value.id,
          phone: saved.value.phoneNumber,
          apiPhone: apiPhone(item.msisdn),
          sog,
          masterSimCode: saved.value.masterSimCode,
        });
        if (sog) run.groups.set(sog.id, sog.ten_goi ?? '');
        await ctx.advance('sims', { saved: 1 });
      }
    }
  }

  private async members(
    ctx: SyncExecutionContext,
    run: RunData,
  ): Promise<void> {
    const groups = new Map(run.groups);
    if (ctx.scope.mode === 'retry' && !ctx.replaySteps?.includes('members')) {
      for (const { stepId, target } of ctx.retryTargets ?? [])
        if (stepId === 'members' && target.groupId)
          groups.set(target.groupId, groups.get(target.groupId) ?? '');
    }
    let completedGroupTotal = 0;
    for (const [groupId, ratingPlanName] of groups) {
      let processedInGroup = 0;
      let groupTotal = 0;
      await this.pages<MemberOfGrItem>(
        'members',
        ctx,
        'memberOfGr',
        '/sim-mgmt/memberOfGr',
        { size: 500, id: groupId, ratingPlanName },
        async (items, totalElements) => {
          processedInGroup += items.length;
          groupTotal = Math.max(
            groupTotal,
            totalElements ?? 0,
            processedInGroup,
          );
          await ctx.advance('members', {
            total: completedGroupTotal + groupTotal,
          });
          for (const item of items) {
            if (!item || !/^84\d{8,12}$/.test(apiPhone(item.msisdn))) {
              await ctx.issue(
                'members',
                'validate-member',
                { kind: 'group', key: groupId, groupId },
                'DATA_MISSING',
                'Thành viên nhóm thiếu định danh hợp lệ.',
              );
              await ctx.advance('members', { processed: 1 });
              continue;
            }
            const msisdn = apiPhone(item.msisdn);
            const saved = await ctx.attempt(
              'members',
              'persist-member',
              {
                kind: 'group',
                key: `${groupId}:${msisdn}`,
                groupId,
                msisdns: [msisdn],
              },
              () => {
                const data = {
                  ratingPlanName: item.ratingPlanName,
                  status: item.status,
                  syncedAt: new Date(),
                };
                return this.prisma.simGroupMember.upsert({
                  where: {
                    accountId_groupId_msisdn: {
                      accountId: ctx.accountId,
                      groupId,
                      msisdn,
                    },
                  },
                  update: data,
                  create: {
                    accountId: ctx.accountId,
                    groupId,
                    msisdn,
                    ...data,
                  },
                });
              },
              { kind: 'db' },
            );
            await ctx.advance('members', {
              processed: 1,
              ...(saved.ok ? { saved: 1 } : {}),
            });
          }
        },
        { groupId },
      );
      completedGroupTotal += groupTotal;
    }
  }

  private monthlyAllowed(
    step: SyncStepId,
    ctx: SyncExecutionContext,
    saved: SavedSim,
  ): boolean {
    if (ctx.scope.mode !== 'retry' || ctx.replaySteps?.includes(step))
      return true;
    const targets = (ctx.retryTargets ?? []).filter(
      (target) =>
        target.stepId === 'masterUsage' || target.stepId === 'simUsage',
    );
    const dependencies = (ctx.retryTargets ?? []).filter(
      (target) =>
        (target.stepId === 'sims' || target.stepId === 'members') &&
        target.target.kind !== 'group',
    );
    const matches = (target: SyncTarget, sim: SavedSim) =>
      [
        target.key,
        ...(target.msisdns ?? []),
        ...(target.identifiers ?? []),
      ].some(
        (value) =>
          apiPhone(value) === sim.apiPhone ||
          this.getRun(ctx).resolvedIdentifiers.get(value) === sim.apiPhone,
      );
    // An unknown failed dependency page requires original-scope replay; no old payload is reused.
    if (
      dependencies.some(
        ({ stepId, target }) =>
          ctx.replaySteps?.includes(stepId) &&
          (target.kind === 'step' ||
            (target.kind === 'page' &&
              !target.identifiers?.length &&
              !target.msisdns?.length)),
      )
    )
      return true;
    if (step === 'simUsage') {
      return (
        targets.some(
          (target) =>
            (target.stepId === 'simUsage' ||
              target.code === 'SOG_UNVERIFIED') &&
            matches(target.target, saved),
        ) || dependencies.some((target) => matches(target.target, saved))
      );
    }
    if (
      targets.some(
        (target) =>
          target.stepId === 'masterUsage' && matches(target.target, saved),
      ) ||
      dependencies.some((target) => matches(target.target, saved))
    )
      return true;
    // A retried member's monthly target still needs the fresh parent package context first.
    return [...this.getRun(ctx).sims.values()].some(
      (child) =>
        child.sog?.msisdn_chu_nhom === Number(saved.apiPhone) &&
        (ctx.replaySteps?.includes('simUsage') ||
          dependencies.some((target) => matches(target.target, child)) ||
          targets.some(
            (target) =>
              (target.stepId === 'simUsage' ||
                target.code === 'SOG_UNVERIFIED') &&
              matches(target.target, child),
          )),
    );
  }

  private async monthlySims(
    step: 'masterUsage' | 'simUsage',
    ctx: SyncExecutionContext,
    run: RunData,
  ): Promise<SavedSim[]> {
    const saved = [...run.sims.values()].filter((sim) =>
      this.monthlyAllowed(step, ctx, sim),
    );
    for (const sim of saved)
      if (!sim.sog && step === 'masterUsage') {
        await ctx.issue(
          step,
          'validate-sog',
          simTarget(sim.apiPhone),
          'SOG_UNVERIFIED',
          'Không xác minh được SOG trong lượt hiện tại; giữ dữ liệu tháng cũ.',
        );
        await ctx.advance(step, { skipped: 1 });
      }
    return saved.filter(
      (sim) =>
        sim.sog &&
        (step === 'masterUsage'
          ? sim.sog.msisdn_chu_nhom === null
          : sim.sog.msisdn_chu_nhom !== null),
    );
  }

  private async saveMonthly(
    step: 'masterUsage' | 'simUsage',
    ctx: SyncExecutionContext,
    sim: SavedSim,
    used: unknown,
    quota: unknown,
    bytes: boolean,
  ): Promise<void> {
    const target = simTarget(sim.apiPhone);
    await ctx.advance(step, { processed: 1 });
    if (!(await this.month(step, ctx, target))) return;
    const dataUsedMB = bytes ? bytesToMB(used) : validMB(used);
    const totalData = validMB(quota);
    if (dataUsedMB === null || totalData === null) {
      await ctx.issue(
        step,
        'validate-monthly',
        target,
        'DATA_MISSING',
        `API ${bytes ? 'detail-plan' : 'searchSanLuongThueBao'} trả về trường thiếu hoặc không hợp lệ: ${[
          ...(dataUsedMB === null
            ? [bytes ? 'dataUseInMonth' : 'dataUsed']
            : []),
          ...(totalData === null
            ? [bytes ? 'limitDataUsage' : 'totalData']
            : []),
        ].join(', ')}; giữ cặp dữ liệu tháng cũ.`,
      );
      return;
    }
    const saved = await ctx.attempt(
      step,
      'persist-monthly',
      target,
      () =>
        this.prisma.$transaction(async (tx) => {
          if (!ctx.isMonthCurrent())
            throw Object.assign(new Error('Tháng đã thay đổi.'), {
              code: 'MONTH_CHANGED',
            });
          const result = await tx.monthlyDataUsage.upsert({
            where: {
              accountId_msisdn_month: {
                accountId: ctx.accountId,
                msisdn: sim.phone,
                month: ctx.month,
              },
            },
            create: {
              accountId: ctx.accountId,
              msisdn: sim.phone,
              month: ctx.month,
              dataUsedMB,
              totalData,
            },
            update: { dataUsedMB, totalData },
          });
          if (!ctx.isMonthCurrent())
            throw Object.assign(new Error('Tháng đã thay đổi.'), {
              code: 'MONTH_CHANGED',
            });
          return result;
        }),
      { kind: 'db', monthly: true },
    );
    if (saved.ok) await ctx.advance(step, { saved: 1 });
  }

  private async masterUsage(
    ctx: SyncExecutionContext,
    run: RunData,
  ): Promise<void> {
    const sims = await this.monthlySims('masterUsage', ctx, run);
    await ctx.advance('masterUsage', { total: sims.length });
    for (let index = 0; index < sims.length; index += 50) {
      const batch = sims.slice(index, index + 50);
      const phones = batch.map((sim) => sim.apiPhone);
      const response = await this.request<VinaphoneMonthlyDataUsageItem[]>(
        'masterUsage',
        ctx,
        'searchSanLuongThueBao',
        {
          kind: 'sim',
          key: `batch:${createHash('sha256').update(phones.join(',')).digest('hex')}`,
          msisdns: phones,
        },
        '/sim-mgmt/searchSanLuongThueBao',
        undefined,
        phones.map(Number),
        true,
      );
      if (!response.ok) {
        await ctx.advance('masterUsage', { processed: batch.length });
        continue;
      }
      const rows = new Map(
        (Array.isArray(response.value) ? response.value : []).map((item) => [
          apiPhone(item.msisdn),
          item,
        ]),
      );
      for (const sim of batch) {
        const item = rows.get(sim.apiPhone);
        await this.saveMonthly(
          'masterUsage',
          ctx,
          sim,
          item?.dataUsed,
          item?.totalData,
          false,
        );
      }
      if (index + 50 < sims.length)
        await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  private async simUsage(
    ctx: SyncExecutionContext,
    run: RunData,
  ): Promise<void> {
    const sims = await this.monthlySims('simUsage', ctx, run);
    await ctx.advance('simUsage', { total: sims.length });
    for (let index = 0; index < sims.length; index += 10) {
      await Promise.all(
        sims.slice(index, index + 10).map(async (sim) => {
          const response = await this.request<VinaphoneDetailPlanResponse>(
            'simUsage',
            ctx,
            'detail-plan',
            simTarget(sim.apiPhone),
            `/sim-mgmt/detail-plan/${sim.apiPhone}`,
            undefined,
            undefined,
            true,
          );
          if (response.ok)
            await this.saveMonthly(
              'simUsage',
              ctx,
              sim,
              response.value?.dataUseInMonth,
              response.value?.limitDataUsage,
              true,
            );
          else await ctx.advance('simUsage', { processed: 1 });
        }),
      );
      if (index + 10 < sims.length)
        await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  private async finalize(
    ctx: SyncExecutionContext,
    run: RunData,
  ): Promise<void> {
    const sims = [...run.sims.values()];
    for (let index = 0; index < sims.length; index += 100) {
      const ids = sims.slice(index, index + 100).map((sim) => sim.id);
      const saved = await ctx.attempt(
        'finalize',
        'sync-alerts',
        {
          kind: 'sim',
          key: `batch:${createHash('sha256').update(ids.join(',')).digest('hex')}`,
          msisdns: sims.slice(index, index + 100).map((sim) => sim.apiPhone),
        },
        () => this.alerts.syncTriggeredAlertsBySimIds(ids),
        { kind: 'db', count: ids.length },
      );
      await ctx.advance('finalize', {
        processed: ids.length,
        ...(saved.ok ? { saved: ids.length } : {}),
      });
    }
    const codes = new Set(
      sims
        .map((sim) => sim.masterSimCode)
        .filter((code): code is string => !!code),
    );
    for (const target of ctx.retryTargets ?? []) {
      if (
        target.stepId === 'finalize' &&
        target.operation === 'aggregate-master' &&
        target.target.kind === 'group'
      )
        codes.add(target.target.key);
    }
    for (const code of codes)
      await ctx.attempt(
        'finalize',
        'aggregate-master',
        { kind: 'group', key: code },
        async () => {
          const masters = await this.prisma.masterSim.findMany({
            where: { accountId: ctx.accountId, code },
            select: { id: true },
          });
          for (const master of masters) {
            const aggregate = await this.prisma.sim.aggregate({
              where: { accountId: ctx.accountId, masterSimCode: code },
              _sum: { usedMB: true },
            });
            await this.prisma.masterSim.updateMany({
              where: { accountId: ctx.accountId, id: master.id },
              data: {
                usedMB: aggregate._sum.usedMB ?? 0,
                syncedAt: new Date(),
              },
            });
          }
        },
        { kind: 'db' },
      );
  }
}
