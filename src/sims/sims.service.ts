import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);
import { MonthlyDataUsage, Prisma, Sim } from '../generated/prisma/index.js';
import { SimStatus } from '../types/common';
import { PrismaService } from '../prisma/prisma.service';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { QuerySimDto } from './dto/query-sim.dto';
import { QueryAllSimsDto } from './dto/query-all-sims.dto';
import { parseSortParam } from './dto/query-sim.dto';
import {
  UpdateSimStatusDto,
  SimStatusAction,
  BatchUpdateSimStatusDto,
  BulkCancelSimsByPhoneDto,
  BulkResetSimsByPhoneDto,
  BulkLockSimsByPhoneDto,
  BulkPendingCancelSimsByPhoneDto,
  BulkPendingRevokeSimsByPhoneDto,
  BulkPendingLockSimsByPhoneDto,
} from './dto/update-sim-status.dto';
import { UpdateFirstUsedAtDto } from './dto/update-first-used-at.dto';
import { UpdateNoteDto } from './dto/update-note.dto';
import { QueryGroupMembersDto } from './dto/query-group-members.dto';
import mapSortStringToOrderInput from '../utils/mapSortStringToOrderInput';

@Injectable()
export class SimsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(query: QuerySimDto) {
    const {
      page = 1,
      pageSize = 50,
      productCode,
      masterSimCode,
      systemStatus,
      status,
      vinaphoneStatus,
      search,
      contractCode,
      imsi,
      internalImsi,
      ratingPlanId,
      groupName,
      groupId,
      simType,
      sort,
      sogIsOwner,
      activeDateFrom,
      activeDateTo,
      simCode,
    } = query;

    const where: Prisma.SimWhereInput = {
      ...(productCode && { productCode }),
      ...(masterSimCode && { masterSimCode }),
      ...(ratingPlanId && { ratingPlanId }),
      ...(systemStatus && { systemStatus }),
      ...(groupName && { groupName }),
      ...(imsi && { imsi: { contains: imsi, mode: 'insensitive' } }),
      ...(internalImsi && {
        internalImsi: { contains: internalImsi, mode: 'insensitive' },
      }),
      ...(contractCode && {
        contractCode: { contains: contractCode, mode: 'insensitive' },
      }),
      ...(groupId?.length && {
        simGroups: { some: { groupId: { in: groupId } } },
      }),
      ...(status && { status }),
      ...(vinaphoneStatus && { vinaphoneStatus }),
      ...(simType !== undefined && { simType }),
      ...(sogIsOwner !== undefined && { sogIsOwner: Boolean(sogIsOwner) }), // 1 → true, 0 → false, undefined → ignore
      ...(search && {
        OR: [
          { phoneNumber: { contains: search, mode: 'insensitive' } },
          { imsi: { contains: search, mode: 'insensitive' } },
          { internalImsi: { contains: search, mode: 'insensitive' } },
        ],
      }),
      ...(activeDateFrom &&
        activeDateTo && {
          vinaphoneActivatedAt: {
            gte: dayjs(activeDateFrom, 'YYYY-MM-DD').startOf('day').toDate(),
            lte: dayjs(activeDateTo, 'YYYY-MM-DD').endOf('day').toDate(),
          },
        }),
      ...(simCode?.length && { simCode: { id: { in: simCode } } }),
    };

    const orderBy: Prisma.SimOrderByWithRelationInput[] =
      mapSortStringToOrderInput<Sim>(sort, [
        'contractCode',
        'phoneNumber',
        'groupName',
        'imsi',
        'internalImsi',
        'ratingPlanName',
        'usedMB',
        'firstUsedAt',
        'vinaphoneActivatedAt',
        'vinaphoneStatus',
        'sogIsOwner',
        'status',
        'note',
        'sogMaster',
        'simCodeLabel',
      ]);

    // Sort by simGroups count is a relation sort — handled separately
    const sortSegment = sort?.split(':');
    const simGroupsOrder =
      sortSegment?.[0] === 'simGroups' &&
      ['asc', 'desc'].includes(sortSegment?.[1])
        ? (sortSegment[1] as 'asc' | 'desc')
        : null;
    const effectiveOrderBy: Prisma.SimOrderByWithRelationInput[] =
      simGroupsOrder
        ? [{ simGroups: { _count: simGroupsOrder } }]
        : orderBy.length
          ? orderBy
          : [{ phoneNumber: 'asc' }];

    // Keep page boundaries stable when multiple SIMs share the sort values.
    effectiveOrderBy.push({ id: 'asc' });

    const [data, total] = await this.prisma.$transaction([
      this.prisma.sim.findMany({
        where,
        orderBy: effectiveOrderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          monthlyDataUsages: {
            select: {
              month: true,
              dataUsedMB: true,
              totalData: true,
            },
          },
          simGroups: {
            select: {
              group: {
                select: {
                  name: true,
                  id: true,
                },
              },
            },
          },
          simCode: { select: { id: true, code: true } },
        },
      }),
      this.prisma.sim.count({ where }),
    ]);

    // Collect all group-IDs and product-codes present in this page so we can
    // fetch alert configs that target groups or product codes (not just simId).
    const simIds = data.map((s) => s.id);
    const groupIds = [
      ...new Set(
        data.flatMap(
          (s) =>
            s.simGroups
              ?.map((sg: { group?: { id?: string } }) => sg.group?.id)
              .filter((id): id is string => !!id) ?? [],
        ),
      ),
    ];
    const productCodes = [
      ...new Set(
        data.map((s) => s.productCode).filter((c): c is string => !!c),
      ),
    ];

    const allMatchingAlerts = await this.prisma.alertConfig.findMany({
      where: {
        OR: [
          { simId: { in: simIds } },
          ...(groupIds.length ? [{ groupId: { in: groupIds } }] : []),
          ...(productCodes.length
            ? [{ productCode: { in: productCodes } }]
            : []),
          { simId: null, groupId: null, productCode: null }, // global alerts
        ],
      },
    });

    const simsWithAlerts = data.map((s) => {
      const simGroupIds =
        s.simGroups
          ?.map((sg: { group?: { id?: string } }) => sg.group?.id)
          .filter((id): id is string => !!id) ?? [];

      const alertConfigs = allMatchingAlerts.filter(
        (a) =>
          (!a.simId && !a.groupId && !a.productCode) || // global
          a.simId === s.id ||
          (a.groupId && simGroupIds.includes(a.groupId)) ||
          (a.productCode && a.productCode === s.productCode),
      );

      return { ...s, alertConfigs };
    });

    return {
      data: simsWithAlerts.map((s) => this.formatSim(s)),
      total,
      page,
      pageSize,
    };
  }

  async getAllSims(query: QueryAllSimsDto = {}) {
    const args = {
      select: {
        id: true,
        phoneNumber: true,
        imsi: true,
        internalImsi: true,
        contractCode: true,
        groupName: true,
        ratingPlanName: true,
        productCode: true,
        systemStatus: true,
        vinaphoneStatus: true,
        sogIsOwner: true,
        sogGroupId: true,
        sogGroupName: true,
        usedMB: true,
        firstUsedAt: true,
        vinaphoneActivatedAt: true,
        note: true,
        status: true,
        simGroups: {
          select: {
            group: {
              select: { id: true, name: true },
            },
          },
        },
      },
      orderBy: [{ phoneNumber: 'asc' }, { id: 'asc' }],
    } satisfies Prisma.SimFindManyArgs;

    // Preserve the array contract for clients that do not request pagination.
    if (query.page === undefined && query.pageSize === undefined) {
      // Bound nested relation reads even for older clients to avoid P2029.
      const pageSize = 500;
      const data: Prisma.SimGetPayload<{ select: typeof args.select }>[] = [];
      for (let skip = 0; ; skip += pageSize) {
        const batch = await this.prisma.sim.findMany({
          ...args,
          skip,
          take: pageSize,
        });
        data.push(...batch);
        if (batch.length < pageSize) return data;
      }
    }
    const { page = 1, pageSize = 500 } = query;
    const [data, total] = await this.prisma.$transaction([
      this.prisma.sim.findMany({
        ...args,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.sim.count(),
    ]);
    return { data, total, page, pageSize };
  }

  async findOne(id: string): Promise<Sim> {
    const sim = await this.prisma.sim.findUnique({ where: { id } });
    if (!sim) throw new NotFoundException(`SIM ${id} không tồn tại`);
    return sim;
  }

  async findDetail(id: string) {
    const sim = await this.prisma.sim.findUnique({
      where: { id },
      include: {
        monthlyDataUsages: {
          select: { month: true, dataUsedMB: true, totalData: true },
        },
        simGroups: {
          select: { group: { select: { id: true, name: true } } },
        },
        simCode: { select: { id: true, code: true } },
      },
    });
    if (!sim) throw new NotFoundException(`SIM ${id} không tồn tại`);
    return this.formatSim(sim);
  }

  async findAllSimsGroupByRatingPlan() {
    const sims = await this.prisma.sim.groupBy({
      by: ['ratingPlanId', 'ratingPlanName'],
      _count: {
        _all: true,
      },
      _sum: {
        usedMB: true,
      },
      orderBy: {
        ratingPlanName: 'asc',
      },
    });
    return sims;
  }

  async updateStatus(id: string, dto: UpdateSimStatusDto) {
    const sim = await this.findOne(id);

    if (dto.action === SimStatusAction.CONFIRM) {
      if (sim.status !== SimStatus.ACTIVE) {
        throw new BadRequestException(
          'Chỉ có thể xác nhận SIM đang ở trạng thái "Chờ xác nhận"',
        );
      }
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.CONFIRMED, confirmedAt: new Date() },
      });
    }

    if (dto.action === SimStatusAction.LOCK) {
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.LOCKED },
      });
    }

    if (dto.action === SimStatusAction.PENDING_CANCEL) {
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.PENDING_CANCEL },
      });
    }

    if (dto.action === SimStatusAction.PENDING_LOCK) {
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.PENDING_LOCK },
      });
    }

    if (dto.action === SimStatusAction.PENDING_REVOKE) {
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.REVOKED },
      });
    }

    if (dto.action === SimStatusAction.CANCEL) {
      return this.prisma.sim.update({
        where: { id },
        data: { status: SimStatus.CANCELLED },
      });
    }

    // Reset về trạng thái NEW và xóa lịch sử dữ liệu
    return this.prisma.$transaction(async (tx) => {
      await tx.usageHistory.deleteMany({ where: { simId: id } });
      await tx.monthlyDataUsage.deleteMany({
        where: { msisdn: sim.phoneNumber },
      });
      // await tx.simGroup.deleteMany({ where: { simId: id } });
      return tx.sim.update({
        where: { id },
        data: {
          status: SimStatus.NEW,
          usedMB: 0,
          firstUsedAt: null,
          confirmedAt: null,
          note: null,
          resetDate: new Date(),
        },
      });
    });
  }

  /** AI-safe assignment: status only; NEW never runs the destructive reset flow. */
  async setInternalStatus(
    ids: string[],
    status: number,
    transaction?: Prisma.TransactionClient,
  ) {
    if (
      !Number.isInteger(status) ||
      status < SimStatus.NEW ||
      status > SimStatus.PENDING_LOCK
    )
      throw new BadRequestException('Trạng thái nội bộ không hợp lệ');
    const work = async (db: Prisma.TransactionClient) => {
      const uniqueIds = [...new Set(ids)];
      const sims = await db.sim.findMany({
        where: { accountId: getCurrentAccountId(), id: { in: uniqueIds } },
        select: { id: true, status: true },
      });
      if (sims.length !== uniqueIds.length)
        throw new BadRequestException('Có SIM không tồn tại');
      if (
        status === SimStatus.CONFIRMED &&
        sims.some(
          (sim) =>
            sim.status !== SimStatus.ACTIVE &&
            sim.status !== SimStatus.CONFIRMED,
        )
      )
        throw new BadRequestException('Chỉ có thể xác nhận SIM đang chờ xác nhận');
      const changed = sims
        .filter((sim) => sim.status !== status)
        .map((sim) => sim.id);
      if (!changed.length) return { count: 0 };
      return db.sim.updateMany({
        where: { accountId: getCurrentAccountId(), id: { in: changed } },
        data: {
          status,
          ...(status === SimStatus.CONFIRMED
            ? { confirmedAt: new Date() }
            : {}),
        },
      });
    };
    return transaction ? work(transaction) : this.prisma.$transaction(work);
  }

  async batchUpdateStatus(dto: BatchUpdateSimStatusDto) {
    const { ids, status } = dto;

    const normalisedIds = ids.map((id) => id.trim()).filter((id) => !!id);

    if (normalisedIds.length === 0) {
      throw new BadRequestException('Danh sách SIM không được rỗng');
    }

    return this.prisma.sim.updateMany({
      where: { id: { in: normalisedIds } },
      data: {
        status,
        ...(status === SimStatus.CONFIRMED ? { confirmedAt: new Date() } : {}),
      },
    });
  }

  private buildPhoneNumberOrInternalImsiWhere(
    values: string[],
  ): Prisma.SimWhereInput {
    const uniqueValues = [...new Set(values)];

    return {
      OR: uniqueValues.flatMap((value) => [
        { phoneNumber: value },
        { internalImsi: { equals: value, mode: 'insensitive' } },
      ]),
    };
  }

  private normaliseBulkIdentifiers(
    dto: { numbers?: string[]; imsis?: string[] },
    emptyMessage = 'Danh sách số điện thoại/IMSI nội bộ không được rỗng',
  ) {
    const values = [...(dto.numbers ?? []), ...(dto.imsis ?? [])];
    const normalised = values
      .map((value) => String(value).trim())
      .filter((value) => value.length > 0);

    if (!normalised.length) {
      throw new BadRequestException(emptyMessage);
    }

    return normalised;
  }

  async bulkCancelSims(dto: BulkCancelSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const result = await this.prisma.sim.updateMany({
      where,
      data: { status: SimStatus.CANCELLED },
    });

    return {
      cancelled: result.count,
      requested: normalised.length,
      notFound: Math.max(normalised.length - result.count, 0),
    };
  }

  async bulkResetSims(dto: BulkResetSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const found = await this.prisma.sim.findMany({
      where,
      select: { id: true, imsi: true, phoneNumber: true },
    });

    if (found.length > 0) {
      const foundIds = found.map((s) => s.id);
      const foundImsis = found
        .map((s) => s.imsi)
        .filter((imsi): imsi is string => !!imsi);
      const foundPhoneNumbers = found.map((s) => s.phoneNumber);

      await this.prisma.$transaction([
        // this.prisma.simGroup.deleteMany({
        //   where: { simId: { in: foundIds } },
        // }),
        this.prisma.usageHistory.deleteMany({
          where: { simId: { in: foundIds } },
        }),
        this.prisma.monthlyDataUsage.deleteMany({
          where: {
            OR: [
              { msisdn: { in: foundPhoneNumbers } },
              { sim: { imsi: { in: foundImsis, mode: 'insensitive' } } },
            ],
          },
        }),
        this.prisma.sim.updateMany({
          where: { id: { in: foundIds } },
          data: {
            status: SimStatus.NEW,
            usedMB: 0,
            firstUsedAt: null,
            confirmedAt: null,
            note: null,
            resetDate: new Date(),
          },
        }),
      ]);
    }

    return {
      reset: found.length,
      requested: normalised.length,
      notFound: Math.max(normalised.length - found.length, 0),
    };
  }

  async bulkLockSims(dto: BulkLockSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const result = await this.prisma.sim.updateMany({
      where,
      data: { status: SimStatus.LOCKED },
    });

    return {
      locked: result.count,
      requested: normalised.length,
      notFound: Math.max(normalised.length - result.count, 0),
    };
  }

  async bulkPendingCancelSims(dto: BulkPendingCancelSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const result = await this.prisma.sim.updateMany({
      where,
      data: { status: SimStatus.PENDING_CANCEL },
    });

    return {
      pendingCancelled: result.count,
      requested: normalised.length,
      notFound: Math.max(normalised.length - result.count, 0),
    };
  }

  async bulkPendingLockSims(dto: BulkPendingLockSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const result = await this.prisma.sim.updateMany({
      where,
      data: { status: SimStatus.PENDING_LOCK },
    });

    return {
      pendingLocked: result.count,
      requested: normalised.length,
      notFound: Math.max(normalised.length - result.count, 0),
    };
  }

  async bulkPendingRevokeSims(dto: BulkPendingRevokeSimsByPhoneDto) {
    const normalised = this.normaliseBulkIdentifiers(dto);
    const where = this.buildPhoneNumberOrInternalImsiWhere(normalised);

    const result = await this.prisma.sim.updateMany({
      where,
      data: { status: SimStatus.REVOKED },
    });

    return {
      pendingRevoked: result.count,
      requested: normalised.length,
      notFound: Math.max(normalised.length - result.count, 0),
    };
  }

  async updateNote(id: string, dto: UpdateNoteDto) {
    await this.findOne(id);
    return this.prisma.sim.update({
      where: { id },
      data: { note: dto.note ?? null },
    });
  }

  async updateFirstUsedAt(id: string, dto: UpdateFirstUsedAtDto) {
    await this.findOne(id);
    return this.prisma.sim.update({
      where: { id },
      data: {
        firstUsedAt: dayjs(dto.firstUsedAt, 'YYYY-MM-DD HH:mm').toDate(),
      },
    });
  }

  /**
   * Generic patch – updates only the fields present in the DTO.
   * Designed to be extended: just add new optional fields to PatchSimDto.
   */
  async patchSim(id: string, dto: import('./dto/patch-sim.dto').PatchSimDto) {
    await this.findOne(id);

    const data: Record<string, unknown> = {};

    if ('note' in dto) data.note = dto.note ?? null;
    if ('usedMB' in dto) data.usedMB = dto.usedMB;
    if ('status' in dto) data.status = dto.status;
    if ('simCodeLabel' in dto) data.simCodeLabel = dto.simCodeLabel ?? null;
    if ('firstUsedAt' in dto) {
      data.firstUsedAt = dto.firstUsedAt
        ? dayjs(dto.firstUsedAt, 'YYYY-MM-DD HH:mm').toDate()
        : null;
    }

    if (Object.keys(data).length === 0) return this.findOne(id);

    return this.prisma.sim.update({ where: { id }, data });
  }

  async getGroupMembers(groupId: string, query: QueryGroupMembersDto) {
    const { page = 1, pageSize = 50, msisdn, internalImsi, sort } = query;
    const searchConditions: Prisma.SimWhereInput[] = [];
    if (msisdn) {
      searchConditions.push({
        phoneNumber: { contains: msisdn, mode: 'insensitive' },
      });
    }
    if (internalImsi) {
      searchConditions.push({
        internalImsi: { contains: internalImsi, mode: 'insensitive' },
      });
    }

    const where: Prisma.SimWhereInput = {
      sogGroupId: groupId,
      sogIsOwner: false,
      ...(searchConditions.length > 0 && { OR: searchConditions }),
    };

    const orderBy = mapSortStringToOrderInput<Sim>(sort, [
      'usedMB',
      'phoneNumber',
      'imsi',
      'internalImsi',
      'note',
      'simCodeLabel',
      'status',
    ]) || [{ phoneNumber: 'asc' as const }];

    const [data, total] = await this.prisma.$transaction([
      this.prisma.sim.findMany({
        where,
        orderBy,
        select: {
          id: true,
          phoneNumber: true,
          imsi: true,
          internalImsi: true,
          note: true,
          simCodeLabel: true,
          ratingPlanName: true,
          status: true,
          usedMB: true,
          simCode: { select: { id: true, code: true } },
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.sim.count({ where }),
    ]);

    return { data, total, page, pageSize };
  }

  formatSim(
    sim: Sim & {
      monthlyDataUsages?: Pick<
        MonthlyDataUsage,
        'month' | 'dataUsedMB' | 'totalData'
      >[];
      simGroups?: unknown[];
      alertConfigs?: unknown[];
    },
  ) {
    return {
      id: sim.id,
      phoneNumber: sim.phoneNumber,
      imsi: sim.imsi,
      internalImsi: sim.internalImsi ?? (sim.imsi ? sim.imsi.slice(-10) : null),
      contractCode: sim.contractCode,
      productCode: sim.productCode,
      masterSimCode: sim.masterSimCode,
      systemStatus: sim.systemStatus,
      vinaphoneStatus: sim.vinaphoneStatus,
      status: sim.status,
      usedMB: sim.usedMB,
      firstUsedAt: sim.firstUsedAt
        ? dayjs(sim.firstUsedAt).utcOffset('+07:00').format('YYYY-MM-DD HH:mm')
        : null,
      confirmedAt: sim.confirmedAt
        ? dayjs(sim.confirmedAt).utcOffset('+07:00').format('YYYY-MM-DD HH:mm')
        : null,
      createdAt: sim.createdAt,
      note: sim.note ?? '',
      sogGroupId: sim.sogGroupId,
      sogGroupName: sim.sogGroupName,
      sogMaGoi: sim.sogMaGoi,
      sogIsOwner: sim.sogIsOwner,
      simType: sim.simType,
      contractInfo: sim.contractInfo,
      customerName: sim.customerName,
      customerCode: sim.customerCode,
      provinceCode: sim.provinceCode,
      groupName: sim.groupName,
      monthlyDataUsages: sim.monthlyDataUsages ?? [],
      simGroups: sim.simGroups ?? [],
      alertConfigs: sim.alertConfigs ?? [],
      vinaphoneActivatedAt: sim.vinaphoneActivatedAt
        ? dayjs(sim.vinaphoneActivatedAt)
            .utcOffset('+07:00')
            .format('YYYY-MM-DD HH:mm')
        : null,
      sogMaster: sim.sogMaster,
      simCode: (sim as any).simCode ?? null,
      simCodeLabel: sim.simCodeLabel ?? null,
    };
  }
}
