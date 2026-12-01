import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { PaginatedResult } from '../../src/types/common';
import { Prisma, Sim } from '../../src/generated/prisma';
import { QueryMasterSimDto } from './dto/query-master-sim.dto';
import { parseSortParam } from '../utils/mapSortStringToOrderInput';

@Injectable()
export class MasterSimsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(params: QueryMasterSimDto): Promise<PaginatedResult<Sim>> {
    const {
      page = 1,
      pageSize = 50,
      search,
      msisdn,
      imsi,
      contractCode,
      ratingPlanId,
      sort,
      groupId,
      groupName,
    } = params;
    const accountId = getCurrentAccountId();
    // Current month matches the dashboard's Asia/Ho_Chi_Minh calendar.
    const month =
      params.month ??
      new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 7);
    const filters: Prisma.Sql[] = [
      Prisma.sql`s.account_id = ${accountId}::uuid`,
      Prisma.sql`s.sog_is_owner = true`,
    ];
    if (ratingPlanId)
      filters.push(Prisma.sql`s.rating_plan_id = ${ratingPlanId}`);
    if (msisdn) filters.push(Prisma.sql`s.phone_number ILIKE ${`%${msisdn}%`}`);
    if (imsi) filters.push(Prisma.sql`s.imsi ILIKE ${`%${imsi}%`}`);
    if (contractCode)
      filters.push(Prisma.sql`s.contract_code ILIKE ${`%${contractCode}%`}`);
    if (search) {
      const term = `%${search}%`;
      filters.push(
        Prisma.sql`(s.phone_number ILIKE ${term} OR s.imsi ILIKE ${term} OR s.internal_imsi ILIKE ${term})`,
      );
    }
    if (groupId || groupName) {
      const groups: Prisma.Sql[] = [];
      if (groupId) groups.push(Prisma.sql`g.id = ${groupId}::uuid`);
      if (groupName) groups.push(Prisma.sql`g.name ILIKE ${`%${groupName}%`}`);
      filters.push(Prisma.sql`EXISTS (
        SELECT 1 FROM sim_groups sg
        JOIN groups g ON g.account_id = sg.account_id AND g.id = sg.group_id
        WHERE sg.account_id = s.account_id AND sg.sim_id = s.id
          AND ${Prisma.join(groups, ' AND ')}
      )`);
    }
    const where = Prisma.join(filters, ' AND ');
    // Both displayed columns require a valid usage/quota pair; missing values stay NULL.
    const validPair = Prisma.sql`u.data_used_mb >= 0 AND u.data_used_mb < 'Infinity'::double precision AND u.total_data >= 0`;
    const sortFields: Record<string, Prisma.Sql> = {
      phoneNumber: Prisma.sql`s.phone_number`,
      imsi: Prisma.sql`s.imsi`,
      internalImsi: Prisma.sql`s.internal_imsi`,
      ratingPlanName: Prisma.sql`s.rating_plan_name`,
      usedMB: Prisma.sql`s.used_mb`,
      contractCode: Prisma.sql`s.contract_code`,
      simGroups: Prisma.sql`(SELECT COUNT(*) FROM sim_groups sg WHERE sg.account_id = s.account_id AND sg.sim_id = s.id)`,
      currentUsedMB: Prisma.sql`CASE WHEN ${validPair} THEN u.data_used_mb END`,
      remainingMB: Prisma.sql`CASE WHEN ${validPair} THEN ROUND((u.total_data - u.data_used_mb)::numeric, 2) END`,
    };
    const orderBy = parseSortParam<Record<string, unknown>>(
      sort,
      Object.keys(sortFields),
    ).map(({ field, order }) => {
      const direction = order === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
      const nulls = ['currentUsedMB', 'remainingMB'].includes(field)
        ? Prisma.sql`NULLS LAST`
        : Prisma.empty;
      return Prisma.sql`${sortFields[field]} ${direction} ${nulls}`;
    });
    // Stable ordering prevents ties from jumping between pages.
    orderBy.push(Prisma.sql`s.phone_number ASC`, Prisma.sql`s.id ASC`);
    return this.prisma.$transaction(
      async (tx) => {
        const [ids, counts] = await Promise.all([
          tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT s.id FROM sims s
          LEFT JOIN monthly_data_usage u
            ON u.account_id = s.account_id AND u.msisdn = s.phone_number AND u.month = ${month}
          WHERE ${where}
          ORDER BY ${Prisma.join(orderBy, ', ')}
          LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
        `),
          tx.$queryRaw<{ total: bigint }[]>(
            Prisma.sql`SELECT COUNT(*) AS total FROM sims s WHERE ${where}`,
          ),
        ]);
        const records = ids.length
          ? await tx.sim.findMany({
              where: { accountId, id: { in: ids.map((row) => row.id) } },
              include: {
                monthlyDataUsages: true,
                simGroups: { include: { group: true } },
              },
            })
          : [];
        const byId = new Map(records.map((record) => [record.id, record]));
        return {
          data: ids.flatMap(({ id }) => {
            const record = byId.get(id);
            return record ? [record] : [];
          }),
          page,
          pageSize,
          total: Number(counts[0]?.total ?? 0),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async findMembers(code: string, query: Record<string, unknown> = {}) {
    const masterSim = await this.prisma.masterSim.findUnique({
      where: { accountId_code: { accountId: getCurrentAccountId(), code } },
    });
    if (!masterSim)
      throw new NotFoundException(`SIM chủ ${code} không tồn tại`);

    const page = Number(query.page ?? 1);
    const pageSize = Number(query.pageSize ?? 50);

    const [data, total] = await this.prisma.$transaction([
      this.prisma.sim.findMany({
        where: { masterSimCode: code },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.sim.count({ where: { masterSimCode: code } }),
    ]);

    return { data, total, page, pageSize };
  }
}
