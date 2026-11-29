import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { CreateSimCodeDto } from './dto/create-sim-code.dto';
import { UpdateSimCodeDto } from './dto/update-sim-code.dto';
import { QuerySimCodeDto } from './dto/query-sim-code.dto';
import { QuerySimCodeSimsDto } from './dto/query-simcode-sims.dto';

@Injectable()
export class SimCodesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(query: QuerySimCodeDto) {
    const { page = 1, pageSize = 50, search, sort } = query;

    const where: Prisma.SimCodeWhereInput = {
      ...(search && { code: { contains: search, mode: 'insensitive' } }),
    };

    // Resolve orderBy — simCount requires a raw sort via _count
    const [sortField, sortDir = 'asc'] = (sort ?? 'code:asc').split(':');
    const direction = sortDir === 'desc' ? 'desc' : 'asc';

    let orderBy: Prisma.SimCodeOrderByWithRelationInput;
    if (sortField === 'simCount') {
      orderBy = { sims: { _count: direction } };
    } else if (sortField === 'createdAt') {
      orderBy = { createdAt: direction };
    } else {
      orderBy = { code: direction };
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.simCode.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { _count: { select: { sims: true } } },
      }),
      this.prisma.simCode.count({ where }),
    ]);

    return { data, total, page, pageSize };
  }

  async findOne(
    id: string,
    db: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    const simCode = await db.simCode.findUnique({
      where: { id, accountId: getCurrentAccountId() },
      include: { _count: { select: { sims: true } } },
    });
    if (!simCode) throw new NotFoundException(`SimCode ${id} không tồn tại`);
    return simCode;
  }

  async getSimIds(id: string): Promise<{ data: string[] }> {
    const simCode = await this.findOne(id);
    const sims = await this.prisma.sim.findMany({
      where: { accountId: getCurrentAccountId(), simCodeLabel: simCode.code },
      select: { id: true },
    });
    return { data: sims.map((s) => s.id) };
  }

  async getSimsDetail(id: string, query: QuerySimCodeSimsDto) {
    const simCode = await this.findOne(id);
    const { page = 1, pageSize = 20, sort } = query;

    const where: Prisma.SimWhereInput = { simCodeLabel: simCode.code };

    const [sortField, sortDir = 'asc'] = (sort ?? 'phoneNumber:asc').split(':');
    const direction = sortDir === 'desc' ? 'desc' : 'asc';

    const allowedFields = [
      'phoneNumber',
      'usedMB',
      'status',
      'firstUsedAt',
    ] as const;
    const field = allowedFields.includes(sortField as any)
      ? sortField
      : 'phoneNumber';
    const orderBy: Prisma.SimOrderByWithRelationInput = { [field]: direction };

    const [sims, total] = await this.prisma.$transaction([
      this.prisma.sim.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          phoneNumber: true,
          usedMB: true,
          status: true,
          firstUsedAt: true,
          ratingPlanName: true,
        },
      }),
      this.prisma.sim.count({ where }),
    ]);

    return { data: sims, total, page, pageSize };
  }

  async create(dto: CreateSimCodeDto, transaction?: Prisma.TransactionClient) {
    return this.inTransaction(transaction, async (tx) => {
      const existing = await tx.simCode.findUnique({
        where: {
          accountId_code: {
            accountId: getCurrentAccountId(),
            code: dto.code,
          },
        },
      });
      if (existing) {
        throw new ConflictException(`Mã SIM "${dto.code}" đã tồn tại`);
      }

      const simCode = await tx.simCode.create({
        data: {
          accountId: getCurrentAccountId(),
          code: dto.code,
          description: dto.description,
        },
      });
      if (dto.simIds?.length) {
        await tx.sim.updateMany({
          where: { accountId: getCurrentAccountId(), id: { in: dto.simIds } },
          data: { simCodeLabel: simCode.code },
        });
      }
      return simCode;
    });
  }

  async update(
    id: string,
    dto: UpdateSimCodeDto,
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (tx) => {
      const simCode = await this.findOne(id, tx);
      if (dto.code) {
        const existing = await tx.simCode.findFirst({
          where: {
            accountId: getCurrentAccountId(),
            code: dto.code,
            NOT: { id },
          },
        });
        if (existing) {
          throw new ConflictException(`Mã SIM "${dto.code}" đã tồn tại`);
        }
      }

      const updated = await tx.simCode.update({
        where: { id, accountId: getCurrentAccountId() },
        data: {
          ...(dto.code && { code: dto.code }),
          ...('description' in dto && { description: dto.description ?? null }),
        },
      });
      const newCode = updated.code;

      // Replace SIM membership when simIds is explicitly provided
      if (dto.simIds !== undefined) {
        await tx.sim.updateMany({
          where: {
            accountId: getCurrentAccountId(),
            simCodeLabel: simCode.code,
          },
          data: { simCodeLabel: null },
        });
        if (dto.simIds.length > 0) {
          await tx.sim.updateMany({
            where: { accountId: getCurrentAccountId(), id: { in: dto.simIds } },
            data: { simCodeLabel: newCode },
          });
        }
      } else if (dto.code && dto.code !== simCode.code) {
        await tx.sim.updateMany({
          where: {
            accountId: getCurrentAccountId(),
            simCodeLabel: simCode.code,
          },
          data: { simCodeLabel: newCode },
        });
      }

      return updated;
    });
  }

  async remove(id: string, transaction?: Prisma.TransactionClient) {
    return this.inTransaction(transaction, async (db) => {
      const simCode = await this.findOne(id, db);
      await db.sim.updateMany({
        where: { accountId: getCurrentAccountId(), simCodeLabel: simCode.code },
        data: { simCodeLabel: null },
      });
      return db.simCode.delete({
        where: { id, accountId: getCurrentAccountId() },
      });
    });
  }

  async assignSims(
    id: string,
    simIds: string[],
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (db) => {
      const code = await this.findOne(id, db);
      const ids = await this.validateSimIds(db, simIds);
      return db.sim.updateMany({
        where: {
          accountId: getCurrentAccountId(),
          id: { in: ids },
          OR: [{ simCodeLabel: null }, { NOT: { simCodeLabel: code.code } }],
        },
        data: { simCodeLabel: code.code },
      });
    });
  }

  async unassignSims(
    id: string,
    simIds: string[],
    transaction?: Prisma.TransactionClient,
  ) {
    return this.inTransaction(transaction, async (db) => {
      const code = await this.findOne(id, db);
      const ids = await this.validateSimIds(db, simIds);
      const count = await db.sim.count({
        where: {
          accountId: getCurrentAccountId(),
          id: { in: ids },
          simCodeLabel: code.code,
        },
      });
      if (count !== ids.length)
        throw new BadRequestException(
          'Có SIM không thuộc mã SIM được yêu cầu gỡ',
        );
      return db.sim.updateMany({
        where: {
          accountId: getCurrentAccountId(),
          id: { in: ids },
          simCodeLabel: code.code,
        },
        data: { simCodeLabel: null },
      });
    });
  }

  private async validateSimIds(db: Prisma.TransactionClient, simIds: string[]) {
    const ids = [...new Set(simIds)];
    if (
      (await db.sim.count({
        where: { accountId: getCurrentAccountId(), id: { in: ids } },
      })) !== ids.length
    )
      throw new BadRequestException('Có SIM không tồn tại');
    return ids;
  }

  private inTransaction<T>(
    transaction: Prisma.TransactionClient | undefined,
    work: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return transaction ? work(transaction) : this.prisma.$transaction(work);
  }
}
