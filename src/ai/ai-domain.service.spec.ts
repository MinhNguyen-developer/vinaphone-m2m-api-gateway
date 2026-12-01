import { BadRequestException, ConflictException } from '@nestjs/common';
import { AiDomainService } from './ai-domain.service';
import { GroupsService } from '../groups/groups.service';
import { SimCodesService } from '../sim-codes/sim-codes.service';
import { SimsService } from '../sims/sims.service';
import { runWithTenant } from '../prisma/tenant-context';
import type { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const S1 = '22222222-2222-4222-8222-222222222221';
const S2 = '22222222-2222-4222-8222-222222222222';
const G = '33333333-3333-4333-8333-333333333333';
const C = '44444444-4444-4444-8444-444444444444';
const baseSim = (id = S1, extra: Record<string, unknown> = {}) => ({
  accountId: ACCOUNT,
  id,
  phoneNumber: id === S1 ? '0912345678' : '0912345679',
  imsi: id === S1 ? '452021234567890' : '452021234567891',
  internalImsi: id === S1 ? '1234567890' : '1234567891',
  status: 2,
  confirmedAt: null,
  simCodeLabel: null,
  productCode: 'M2M',
  usedMB: 1536,
  firstUsedAt: new Date('2026-11-01T00:00:00Z'),
  note: 'Ghi chú',
  ...extra,
});
function matches(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([key, value]: [string, any]) => {
    if (value === undefined) return true;
    if (key === 'OR') return value.some((item: any) => matches(row, item));
    if (key === 'AND')
      return (Array.isArray(value) ? value : [value]).every((item: any) =>
        matches(row, item),
      );
    if (key === 'NOT')
      return (
        !Object.keys(value).some((field) => row[field] == null) &&
        !matches(row, value)
      );
    if (value && typeof value === 'object') {
      if ('in' in value) return value.in.includes(row[key]);
      if ('equals' in value) return row[key] === value.equals;
      if ('contains' in value)
        return String(row[key] ?? '').includes(value.contains);
      return row[key] != null && matches(row[key], value);
    }
    return row[key] === value;
  });
}
function fixture() {
  const tables: Record<string, any[]> = {
    sim: [baseSim()],
    group: [
      { id: G, accountId: ACCOUNT, name: 'Nhóm A', description: 'Mô tả' },
    ],
    simCode: [{ id: C, accountId: ACCOUNT, code: 'A', description: 'Mã A' }],
    simGroup: [],
    alertConfig: [],
    alertCheck: [],
  };
  const db: any = {};
  for (const name of Object.keys(tables)) {
    db[name] = {
      findMany: jest.fn(async (args: any = {}) => {
        const rows = tables[name]
          .filter((row) =>
            matches(
              name === 'alertCheck'
                ? {
                    ...row,
                    alert: tables.alertConfig.find((a) => a.id === row.alertId),
                  }
                : row,
              args.where,
            ),
          )
          .sort((a, b) =>
            String(a.id ?? a.simId).localeCompare(String(b.id ?? b.simId)),
          );
        return rows
          .slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? rows.length))
          .map((row) => ({ ...row }));
      }),
      findUnique: jest.fn(
        async (args: any) =>
          tables[name].find((row) => matches(row, args.where)) ?? null,
      ),
      findFirst: jest.fn(
        async (args: any) =>
          tables[name].find((row) => matches(row, args.where)) ?? null,
      ),
      count: jest.fn(
        async (args: any = {}) =>
          tables[name].filter((row) => matches(row, args.where)).length,
      ),
      updateMany: jest.fn(async (args: any) => {
        const rows = tables[name].filter((row) => matches(row, args.where));
        rows.forEach((row) => Object.assign(row, args.data));
        return { count: rows.length };
      }),
      deleteMany: jest.fn(async (args: any) => {
        const rows = tables[name].filter((row) => matches(row, args.where));
        tables[name] = tables[name].filter((row) => !rows.includes(row));
        return { count: rows.length };
      }),
      createMany: jest.fn(async (args: any) => {
        tables[name].push(...args.data);
        return { count: args.data.length };
      }),
    };
  }
  db.$executeRaw = jest.fn().mockResolvedValue(0);
  db.$transaction = jest.fn(async (work: any) => work(db));
  const prisma = db as PrismaService;
  const service = new AiDomainService(
    prisma,
    new GroupsService(prisma),
    new SimCodesService(prisma),
    new SimsService(prisma),
  );
  const inTenant = <T>(work: () => T) => runWithTenant(ACCOUNT, work);
  return { tables, db, service, inTenant, tx: db as Prisma.TransactionClient };
}

describe('AI domain proposal safety', () => {
  it('prepares the entire group without exposing identifiers to the model and detects new members', async () => {
    const f = fixture();
    f.tables.simGroup.push({ accountId: ACCOUNT, simId: S1, groupId: G });
    const prepared = await f.inTenant(() =>
      f.service.prepare({
        operation: 'remove_group_sims',
        target: 'Nhóm A',
        selection: { type: 'group', target: 'Nhóm A' },
      } as any),
    );
    expect(prepared.command.simIds).toEqual([S1]);
    expect(prepared.preview.rows[0]).toMatchObject({
      phoneNumber: '0912345678',
      imsi: '452021234567890',
    });
    f.tables.sim.push(baseSim(S2));
    f.tables.simGroup.push({ accountId: ACCOUNT, simId: S2, groupId: G });
    await expect(
      f.inTenant(() => f.service.review(prepared.command, f.tx)),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('refuses an empty source group instead of preparing an empty write', async () => {
    const f = fixture();
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          status: 5,
          selection: { type: 'group', target: 'Nhóm A' },
        } as any),
      ),
    ).rejects.toThrow('trống');
  });
  it('blocks a phone identifier matching another SIM internal IMSI', async () => {
    const f = fixture();
    f.tables.sim.push(baseSim(S2, { internalImsi: '0912345678' }));
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          identifiers: ['0912345678'],
          status: 5,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('deduplicates phone and full IMSI into frozen UUIDs and shows before/after status', async () => {
    const f = fixture();
    const prepared = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['0912345678', '452021234567890'],
        status: 3,
      }),
    );
    expect(prepared.command).toMatchObject({ simIds: [S1], inputCount: 2 });
    expect(prepared.preview).toMatchObject({
      total: 1,
      rows: [
        {
          phoneNumber: '0912345678',
          imsi: '452021234567890',
          internalImsi: '1234567890',
          before: 'Đang hoạt động',
          after: 'Đã xác nhận',
        },
      ],
    });
    expect(prepared.snapshot).toMatch(/^[a-f0-9]{64}$/);
    for (const [args] of f.db.sim.findMany.mock.calls)
      expect(args.where.accountId).toBe(ACCOUNT);
  });
  it('blocks every proposal if even one identifier is unresolved or membership is wrong', async () => {
    const f = fixture();
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          identifiers: ['0912345678', '0999999999'],
          status: 5,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'remove_group_sims',
          target: 'Nhóm A',
          identifiers: ['0912345678'],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'unassign_sim_code',
          target: 'A',
          identifiers: ['0912345678'],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('blocks ambiguous group names and frozen targets that disappear', async () => {
    const f = fixture();
    f.tables.group.push({ id: C, accountId: ACCOUNT, name: 'Nhóm A' });
    await expect(
      f.inTenant(() =>
        f.service.prepare({ operation: 'delete_group', target: 'Nhóm A' }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    f.tables.group.pop();
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 5,
      }),
    );
    f.tables.sim = [];
    await expect(
      f.inTenant(() => f.service.review(p.command, f.tx)),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('includes group cascade alert/check state in preview and stale snapshot', async () => {
    const f = fixture();
    f.tables.simGroup.push({ accountId: ACCOUNT, groupId: G, simId: S1 });
    f.tables.alertConfig.push({
      accountId: ACCOUNT,
      id: 'alert',
      groupId: G,
      label: 'Cảnh báo',
      thresholdMB: 50,
      status: 1,
    });
    f.tables.alertCheck.push({
      accountId: ACCOUNT,
      id: 'check',
      alertId: 'alert',
      simId: S1,
      checked: false,
    });
    const p = await f.inTenant(() =>
      f.service.prepare({ operation: 'delete_group', target: 'Nhóm A' }),
    );
    expect(p.preview.notices?.join(' ')).toContain('1 cấu hình cảnh báo');
    expect(p.preview.notices?.join(' ')).toContain('1 lịch sử kiểm tra');
    f.tables.alertCheck[0].checked = true;
    const review = await f.inTenant(() => f.service.review(p.command, f.tx));
    expect(review.snapshot).not.toBe(p.snapshot);
  });
  it('ignores unrelated usage changes but detects relevant identity and membership changes', async () => {
    const f = fixture();
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 5,
      }),
    );
    f.tables.sim[0].usedMB += 20;
    expect(
      (await f.inTenant(() => f.service.review(p.command, f.tx))).snapshot,
    ).toBe(p.snapshot);
    f.tables.sim[0].imsi = '452021234567899';
    expect(
      (await f.inTenant(() => f.service.review(p.command, f.tx))).snapshot,
    ).not.toBe(p.snapshot);
  });
  it('blocks confirmation from NEW, permits unchanged CONFIRMED and preserves source data setting NEW', async () => {
    const f = fixture();
    f.tables.sim[0].status = 1;
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          identifiers: ['0912345678'],
          status: 3,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    f.tables.sim[0].status = 3;
    const noop = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 3,
      }),
    );
    expect(
      await f.inTenant(() => f.service.execute(noop.command, f.tx)),
    ).toMatchObject({ affected: 0 });
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 1,
      }),
    );
    expect(
      await f.inTenant(() => f.service.execute(p.command, f.tx)),
    ).toMatchObject({ affected: 1 });
    expect(f.tables.sim[0]).toMatchObject({
      status: 1,
      usedMB: 1536,
      imsi: '452021234567890',
      note: 'Ghi chú',
      firstUsedAt: new Date('2026-11-01T00:00:00Z'),
    });
  });
  it('adds/removes only requested group membership', async () => {
    const f = fixture();
    f.tables.sim.push(baseSim(S2));
    f.tables.simGroup.push({ accountId: ACCOUNT, groupId: G, simId: S2 });
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'add_group_sims',
        target: 'Nhóm A',
        identifiers: ['0912345678'],
      }),
    );
    await f.inTenant(() => f.service.execute(p.command, f.tx));
    expect(f.tables.simGroup.map((m) => m.simId).sort()).toEqual([S1, S2]);
    const remove = await f.inTenant(() =>
      f.service.prepare({
        operation: 'remove_group_sims',
        target: 'Nhóm A',
        identifiers: ['0912345678'],
      }),
    );
    await f.inTenant(() => f.service.execute(remove.command, f.tx));
    expect(f.tables.simGroup.map((m) => m.simId)).toEqual([S2]);
  });
  it('caps affected deletion scope at 500 and refuses silent export truncation', async () => {
    const f = fixture();
    f.tables.sim = Array.from({ length: 501 }, (_, i) => baseSim(`sim-${i}`));
    f.tables.simGroup = f.tables.sim.map((s) => ({
      accountId: ACCOUNT,
      groupId: G,
      simId: s.id,
    }));
    await expect(
      f.inTenant(() =>
        f.service.prepare({ operation: 'delete_group', target: 'Nhóm A' }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    f.tables.sim = Array.from({ length: 10001 }, (_, i) => baseSim(`sim-${i}`));
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'export_sims',
          scope: { type: 'all' },
          columns: ['phone'],
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('exports only approved frozen targets with explicit server projections', async () => {
    const f = fixture();
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'export_sims',
        scope: { type: 'all' },
        columns: ['phone', 'imsi', 'usedMB', 'status'],
      }),
    );
    f.tables.sim.push(baseSim(S2));
    f.tables.sim[0].usedMB = 2048;
    const result = await f.inTenant(() =>
      f.service.exportRows(p.command, f.tx),
    );
    expect(result.rows).toEqual([
      {
        phone: '0912345678',
        imsi: '452021234567890',
        usedMB: 2048,
        status: 'Đang hoạt động',
      },
    ]);
    expect(result.total).toBe(1);
    const args = f.db.sim.findMany.mock.calls.at(-1)[0];
    expect(args.select).toMatchObject({
      id: true,
      phoneNumber: true,
      imsi: true,
      usedMB: true,
      status: true,
    });
    expect(args.select.note).toBeUndefined();
    expect(args.take).toBeLessThanOrEqual(500);
    f.tables.sim = [];
    await expect(
      f.inTenant(() => f.service.exportRows(p.command, f.tx)),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('assigns previously unassigned SIMs, shows prior codes and preserves other members', async () => {
    const f = fixture();
    f.tables.sim.push(baseSim(S2, { simCodeLabel: 'A' }));
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'assign_sim_code',
        target: 'A',
        identifiers: ['0912345678'],
      }),
    );
    expect(p.preview.rows[0]).toMatchObject({ before: null, after: 'A' });
    expect(
      await f.inTenant(() => f.service.execute(p.command, f.tx)),
    ).toMatchObject({ affected: 1 });
    expect(f.tables.sim.map((sim) => sim.simCodeLabel)).toEqual(['A', 'A']);
    const remove = await f.inTenant(() =>
      f.service.prepare({
        operation: 'unassign_sim_code',
        target: 'A',
        identifiers: ['0912345678'],
      }),
    );
    await f.inTenant(() => f.service.execute(remove.command, f.tx));
    expect(f.tables.sim.map((sim) => sim.simCodeLabel)).toEqual([null, 'A']);
  });
  it('exports current values without making an approved export stale', async () => {
    const f = fixture();
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'export_sims',
        scope: { type: 'all' },
        columns: ['phone', 'imsi', 'status', 'vinaphoneStatus'],
      }),
    );
    Object.assign(f.tables.sim[0], {
      phoneNumber: '0911111111',
      imsi: '452020000000000',
      status: 7,
      vinaphoneStatus: 2,
    });
    expect(
      (await f.inTenant(() => f.service.review(p.command, f.tx))).snapshot,
    ).toBe(p.snapshot);
    const result = await f.inTenant(() =>
      f.service.exportRows(p.command, f.tx),
    );
    expect(result.rows).toEqual([
      {
        phone: '0911111111',
        imsi: '452020000000000',
        status: 'Chờ thu hồi',
        vinaphoneStatus: 'Đang hoạt động',
      },
    ]);
  });
  it('pages all export reads and never drops the final row', async () => {
    const f = fixture();
    f.tables.sim = Array.from({ length: 501 }, (_, i) =>
      baseSim('sim-' + String(i).padStart(4, '0'), {
        phoneNumber: '09' + String(i).padStart(8, '0'),
      }),
    );
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'export_sims',
        scope: { type: 'all' },
        columns: ['phone'],
      }),
    );
    const result = await f.inTenant(() =>
      f.service.exportRows(p.command, f.tx),
    );
    expect(result.total).toBe(501);
    expect(result.rows.at(-1)).toEqual({ phone: '0900000500' });
    for (const [args] of f.db.sim.findMany.mock.calls)
      expect(args.take).toBeLessThanOrEqual(500);
  });
  it('warns on alert string references when renaming or deleting a SIM code', async () => {
    const f = fixture();
    f.tables.sim[0].simCodeLabel = 'A';
    f.tables.alertConfig.push({
      accountId: ACCOUNT,
      id: 'alert',
      simCodeLabel: 'A',
      label: 'Cảnh báo mã A',
      thresholdMB: 50,
      status: 1,
    });
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'update_sim_code',
        target: 'A',
        name: 'B',
      }),
    );
    expect(p.preview.rows[0]).toMatchObject({ before: 'A', after: 'B' });
    expect(p.preview.notices?.join(' ')).toContain('vẫn tham chiếu chuỗi mã A');
    f.tables.sim.push(baseSim(S2, { simCodeLabel: 'A' }));
    expect(
      (await f.inTenant(() => f.service.review(p.command, f.tx))).snapshot,
    ).not.toBe(p.snapshot);
  });
  it('shows the exact membership effect and missing IMSI values in create/delete previews', async () => {
    const f = fixture();
    f.tables.sim[0].imsi = null;
    f.tables.sim[0].internalImsi = null;
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'create_group',
        name: 'Nhóm mới',
        identifiers: ['0912345678'],
      }),
    );
    expect(p.preview.rows[0]).toMatchObject({
      imsi: 'Chưa có IMSI',
      internalImsi: 'Chưa có IMSI nội bộ',
      after: 'Thuộc nhóm Nhóm mới',
    });
    f.tables.simGroup.push({ accountId: ACCOUNT, simId: S1, groupId: G });
    const removed = await f.inTenant(() =>
      f.service.prepare({ operation: 'delete_group', target: 'Nhóm A' }),
    );
    expect(removed.preview.rows[0].after).toBe('Gỡ khỏi Nhóm A');
  });
  it('resolves international phone formatting exactly and pages identifier lookup', async () => {
    const f = fixture();
    const p = await f.inTenant(() =>
      f.service.prepare({
        operation: 'set_sim_status',
        identifiers: ['+84 (912) 345-678'],
        status: 5,
      }),
    );
    expect(p.command.simIds).toEqual([S1]);
    for (const [args] of f.db.sim.findMany.mock.calls)
      expect(args.take).toBeLessThanOrEqual(500);
  });
  it.each(['01388111909', '841388111909', '+841388111909'])(
    'resolves all supported M2M phone formats to the same SIM stored as %s',
    async (phoneNumber) => {
      const f = fixture();
      f.tables.sim[0].phoneNumber = phoneNumber;
      const proposal = await f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          identifiers: ['01388111909', '841388111909', '+841388111909'],
          status: 5,
        }),
      );
      expect(proposal.command).toMatchObject({ simIds: [S1], inputCount: 3 });
      expect(proposal.preview.total).toBe(1);
      expect(proposal.preview.rows[0].phoneNumber).toBe(phoneNumber);
    },
  );
  it('blocks a normalized M2M phone that also exactly matches another SIM IMSI', async () => {
    const f = fixture();
    f.tables.sim[0].phoneNumber = '01388111909';
    f.tables.sim.push(baseSim(S2, { imsi: '841388111909' }));
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'set_sim_status',
          identifiers: ['841388111909'],
          status: 5,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('keeps all search results scoped and bounded across supported resources', async () => {
    const f = fixture();
    for (const resource of ['sims', 'groups', 'sim_codes'] as const) {
      await f.inTenant(() => f.service.search(resource, 'A'));
    }
    for (const model of ['sim', 'group', 'simCode']) {
      const args = f.db[model].findMany.mock.calls[0][0];
      expect(args.where.accountId).toBe(ACCOUNT);
      expect(args.take).toBe(20);
    }
  });
  it('identifies the exact SIMs that must be removed from an invalid membership scope', async () => {
    const f = fixture();
    f.tables.sim.push(baseSim(S2));
    f.tables.simGroup.push({ accountId: ACCOUNT, simId: S1, groupId: G });
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'remove_group_sims',
          target: 'Nhóm A',
          identifiers: ['0912345678', '0912345679'],
        }),
      ),
    ).rejects.toThrow('0912345679');
    await expect(
      f.inTenant(() =>
        f.service.prepare({
          operation: 'unassign_sim_code',
          target: 'A',
          identifiers: ['0912345679'],
        }),
      ),
    ).rejects.toThrow('0912345679');
  });
  it('does not access business data without a tenant context', async () => {
    const f = fixture();
    await expect(f.service.search('sims', '0912345678')).rejects.toThrow(
      'tenant',
    );
    expect(f.db.sim.findMany).not.toHaveBeenCalled();
  });
});

describe('server user text identifier evidence', () => {
  it.each(['Khóa 0912345', 'Khóa 0912345679', 'Khóa X0912345678Y'])(
    'does not expand or correct %s into another full identifier',
    async (userText) => {
      const f = fixture();
      await expect(
        f.inTenant(() =>
          f.service.prepare(
            {
              operation: 'set_sim_status',
              status: 5,
              identifiers: ['0912345678'],
            },
            { conversationId: G, userText, bindings: [] } as any,
          ),
        ),
      ).rejects.toMatchObject({ status: 400 });
    },
  );
});

describe('explicit phone normalization evidence', () => {
  it.each(['Khóa +84 (912)345-678', 'Khóa 0912 345 678', 'Khóa 0912345678'])(
    'keeps accepted existing phone formatting %s',
    async (userText) => {
      const f = fixture();
      const prepared = await f.inTenant(() =>
        f.service.prepare(
          {
            operation: 'set_sim_status',
            status: 5,
            identifiers: ['0912345678'],
          },
          { conversationId: G, userText, bindings: [] },
        ),
      );
      expect(prepared.command.simIds).toEqual([S1]);
    },
  );
});

describe('complete numeric token provenance regressions', () => {
  it.each([
    ['Khóa 0912345678-9', '0912345678'],
    ['Khóa 0912345678 9', '0912345678'],
    ['Khóa 0912345678.9', '0912345678'],
    ['Khóa 0912345678-9X', '0912345678'],
    ['Khóa 00123456789012-3', '00123456789012'],
    ['Khóa 1234567890-1', '1234567890'],
  ])(
    'rejects a formatted numeric prefix in %s before DB access',
    async (userText, identifier) => {
      const f = fixture();
      await expect(
        f.inTenant(() =>
          f.service.prepare(
            {
              operation: 'set_sim_status',
              status: 5,
              identifiers: [identifier],
            },
            { conversationId: G, userText, bindings: [] },
          ),
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(f.db.$transaction).not.toHaveBeenCalled();
    },
  );
  it.each([', ', '\n', ' '])(
    'preserves two complete explicit identifiers separated by %j',
    async (separator) => {
      const f = fixture();
      f.tables.sim.push(baseSim(S2));
      const result = await f.inTenant(() =>
        f.service.prepare(
          {
            operation: 'set_sim_status',
            status: 5,
            identifiers: ['0912345678', '0912345679'],
          },
          {
            conversationId: G,
            userText: `Khóa 0912345678${separator}0912345679`,
            bindings: [],
          },
        ),
      );
      expect(result.command.simIds).toEqual([S1, S2]);
    },
  );
});
