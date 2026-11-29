import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateGroupDto } from './dto/create-group.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import { PaginatedResult } from '../types/common';
import { Group, Prisma } from '../generated/prisma';
import { QueryGroupDto } from './dto/query-group.dto';
import { getCurrentAccountId } from '../prisma/tenant-context';

@Injectable()
export class GroupsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(query: QueryGroupDto): Promise<PaginatedResult<Group>> {
    const { page = 1, pageSize = 50, search, sort } = query;

    const [sortField, sortDirRaw] = (sort ?? '').split(':');
    const sortDir = sortDirRaw === 'desc' ? 'desc' : 'asc';

    const where: Prisma.GroupWhereInput = {
      ...(search && { name: { contains: search, mode: 'insensitive' } }),
    };

    // totalUsedMB is a computed aggregate — requires raw SQL for correct pagination
    if (sortField === 'totalUsedMB') {
      const accountId = getCurrentAccountId();
      const searchFilter = search
        ? Prisma.sql`WHERE g.account_id = ${accountId} AND g.name ILIKE ${`%${search}%`}`
        : Prisma.sql`WHERE g.account_id = ${accountId}`;
      const direction = sortDir === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
      const offset = (page - 1) * pageSize;

      const [countResult, rawGroups] = await Promise.all([
        this.prisma.$queryRaw<{ count: bigint }[]>`
          SELECT COUNT(DISTINCT g.id) AS count
          FROM groups g
          ${searchFilter}
        `,
        this.prisma.$queryRaw<
          {
            id: string;
            name: string;
            description: string | null;
            created_at: Date;
            sim_count: bigint;
            total_used_mb: bigint;
          }[]
        >`
          SELECT
            g.id,
            g.name,
            g.description,
            g.created_at,
            COUNT(sg.sim_id) AS sim_count,
            COALESCE(SUM(s.used_mb), 0) AS total_used_mb
          FROM groups g
          LEFT JOIN sim_groups sg ON sg.group_id = g.id
          LEFT JOIN sims s ON s.id = sg.sim_id
          ${searchFilter}
          GROUP BY g.id, g.name, g.description, g.created_at
          ORDER BY total_used_mb ${direction}
          LIMIT ${pageSize} OFFSET ${offset}
        `,
      ]);

      return {
        data: rawGroups.map((g) => ({
          id: g.id,
          name: g.name,
          description: g.description ?? '',
          simCount: Number(g.sim_count),
          totalUsedMB: Number(g.total_used_mb),
          createdAt: g.created_at,
        })) as unknown as Group[],
        total: Number(countResult[0]?.count ?? 0),
        page,
        pageSize,
      };
    }

    // Standard Prisma orderBy for name / createdAt
    let orderBy: Prisma.GroupOrderByWithRelationInput = { createdAt: 'desc' };
    if (sortField === 'name') orderBy = { name: sortDir };
    else if (sortField === 'createdAt') orderBy = { createdAt: sortDir };

    const [groups, total] = await this.prisma.$transaction([
      this.prisma.group.findMany({
        where,
        include: {
          _count: { select: { simGroups: true } },
          simGroups: { include: { sim: { select: { usedMB: true } } } },
        },
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.group.count({ where }),
    ]);

    return {
      data: groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description ?? '',
        simCount: g._count.simGroups,
        totalUsedMB: g.simGroups.reduce((acc, sg) => acc + sg.sim.usedMB, 0),
        createdAt: g.createdAt,
      })) as unknown as Group[],
      total,
      page,
      pageSize,
    };
  }

  async getAllGroups() {
    const groups = await this.prisma.group.findMany();

    return {
      data: groups,
    };
  }

  async getSimIds(id: string) {
    await this.findOneOrThrow(id);
    const simGroups = await this.prisma.simGroup.findMany({
      where: { groupId: id, accountId: getCurrentAccountId() },
      select: { simId: true },
    });
    return { data: simGroups.map((sg) => sg.simId) };
  }

  async create(dto: CreateGroupDto, transaction?: Prisma.TransactionClient) {
    return this.inTransaction(transaction, async (tx) => {
      const simIds = await this.resolveSimIds(
        tx,
        dto.simIds,
        dto.simIdentifiers,
      );
      const group = await tx.group.create({
        data: {
          accountId: getCurrentAccountId(),
          name: dto.name,
          description: dto.description,
          simGroups: simIds.length
            ? {
                create: simIds.map((simId) => ({
                  accountId: getCurrentAccountId(),
                  simId,
                })),
              }
            : undefined,
        },
        include: { _count: { select: { simGroups: true } } },
      });
      return {
        id: group.id,
        name: group.name,
        description: group.description ?? '',
        simCount: group._count.simGroups,
        createdAt: group.createdAt,
      };
    });
  }

  async update(
    id: string,
    dto: UpdateGroupDto,
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (tx) => {
      await this.findOneOrThrow(id, tx);
      const hasSimMembershipUpdate =
        dto.simIds !== undefined || dto.simIdentifiers !== undefined;
      const simIds = hasSimMembershipUpdate
        ? await this.resolveSimIds(tx, dto.simIds, dto.simIdentifiers)
        : undefined;

      const group = await tx.group.update({
        where: { id, accountId: getCurrentAccountId() },
        data: {
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.description !== undefined && {
            description: dto.description,
          }),
        },
      });

      // If SIM identifiers are provided, replace all sim memberships.
      if (simIds !== undefined) {
        await tx.simGroup.deleteMany({
          where: { groupId: id, accountId: getCurrentAccountId() },
        });
        if (simIds.length > 0) {
          await tx.simGroup.createMany({
            data: simIds.map((simId) => ({
              accountId: getCurrentAccountId(),
              simId,
              groupId: id,
            })),
            skipDuplicates: true,
          });
        }
      }

      const updated = await tx.group.findUnique({
        where: { id, accountId: getCurrentAccountId() },
        include: { _count: { select: { simGroups: true } } },
      });
      return {
        id: updated!.id,
        name: updated!.name,
        description: updated!.description ?? '',
        simCount: updated!._count.simGroups,
        createdAt: updated!.createdAt,
      };
    });
  }

  async remove(id: string, transaction?: Prisma.TransactionClient) {
    const db = transaction ?? this.prisma;
    await this.findOneOrThrow(id, db);
    await db.group.delete({ where: { id, accountId: getCurrentAccountId() } });
  }

  /** Partial membership operations deliberately never replace other members. */
  async addSims(
    id: string,
    simIds: string[],
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (db) => {
      await this.findOneOrThrow(id, db);
      const ids = await this.resolveSimIds(db, simIds);
      return db.simGroup.createMany({
        data: ids.map((simId) => ({
          accountId: getCurrentAccountId(),
          groupId: id,
          simId,
        })),
        skipDuplicates: true,
      });
    });
  }

  async removeSims(
    id: string,
    simIds: string[],
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (db) => {
      await this.findOneOrThrow(id, db);
      const ids = await this.resolveSimIds(db, simIds);
      const members = await db.simGroup.findMany({
        where: {
          accountId: getCurrentAccountId(),
          groupId: id,
          simId: { in: ids },
        },
        select: { simId: true },
      });
      if (members.length !== ids.length)
        throw new BadRequestException(
          'Có SIM không thuộc nhóm được yêu cầu gỡ',
        );
      return db.simGroup.deleteMany({
        where: {
          accountId: getCurrentAccountId(),
          groupId: id,
          simId: { in: ids },
        },
      });
    });
  }

  private inTransaction<T>(
    transaction: Prisma.TransactionClient | undefined,
    work: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return transaction ? work(transaction) : this.prisma.$transaction(work);
  }

  private async findOneOrThrow(
    id: string,
    db: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const group = await db.group.findUnique({
      where: { id, accountId: getCurrentAccountId() },
    });
    if (!group) throw new NotFoundException(`Nhóm ${id} không tồn tại`);
    return group;
  }

  private async resolveSimIds(
    db: PrismaService | Prisma.TransactionClient,
    simIds?: string[],
    simIdentifiers?: string[],
  ): Promise<string[]> {
    const resolvedIds = new Set(simIds ?? []);
    const identifiers = Array.from(
      new Set(
        (simIdentifiers ?? [])
          .map((identifier) => identifier.trim())
          .filter(Boolean),
      ),
    );

    if (identifiers.length > 0) {
      const sims = await db.sim.findMany({
        where: {
          accountId: getCurrentAccountId(),
          OR: [
            { phoneNumber: { in: identifiers } },
            { internalImsi: { in: identifiers } },
          ],
        },
        select: { id: true, phoneNumber: true, internalImsi: true },
      });
      const identifierToId = new Map<string, string>();
      sims.forEach((sim) => {
        identifierToId.set(sim.phoneNumber, sim.id);
        if (sim.internalImsi) identifierToId.set(sim.internalImsi, sim.id);
        resolvedIds.add(sim.id);
      });

      const notFound = identifiers.filter(
        (identifier) => !identifierToId.has(identifier),
      );
      if (notFound.length > 0) {
        throw new BadRequestException(
          'Không tìm thấy SIM theo số điện thoại hoặc IMSI nội bộ: ' +
            notFound.join(', '),
        );
      }
    }

    if (resolvedIds.size > 0) {
      const existing = await db.sim.findMany({
        where: {
          accountId: getCurrentAccountId(),
          id: { in: Array.from(resolvedIds) },
        },
        select: { id: true },
      });
      if (existing.length !== resolvedIds.size) {
        const existingIds = new Set(existing.map((sim) => sim.id));
        const notFoundIds = Array.from(resolvedIds).filter(
          (simId) => !existingIds.has(simId),
        );
        throw new BadRequestException(
          'Không tìm thấy SIM theo ID: ' + notFoundIds.join(', '),
        );
      }
    }

    return Array.from(resolvedIds);
  }
}
