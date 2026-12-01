import { AiActionsService } from './ai-actions.service';
import { runWithTenant } from '../prisma/tenant-context';
const accountId = '0f6462cc-2e64-4f50-931b-4e379023ad14';
const id = '10000000-0000-4000-8000-000000000001';
function setup() {
  const row = {
    id,
    accountId,
    conversationId: id,
    operation: 'set_sim_status',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60000),
    createdAt: new Date(),
    command: { operation: 'set_sim_status' },
    snapshot: 'before',
    preview: {
      title: 'Đổi trạng thái',
      description: '',
      columns: [],
      rows: [{ phone: '0123' }],
      total: 1,
    },
    result: null,
  };
  let chain = Promise.resolve();
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ id }]),
    aiConversation: {
      findFirst: jest.fn(async () => ({
        id,
        accountId,
        archivedAt: null,
        activeTurnId: null,
        leaseExpiresAt: null,
      })),
      update: jest.fn(async ({ data }: { data: unknown }) => ({
        id,
        ...(data as object),
      })),
    },
    aiAction: {
      findFirst: jest
        .fn()
        .mockImplementation(async ({ where }: any) =>
          where.accountId === accountId ? row : null,
        ),
      update: jest
        .fn()
        .mockImplementation(async ({ data }: any) => Object.assign(row, data)),
      updateMany: jest.fn().mockImplementation(async ({ data }: any) => {
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  const prisma: any = {
    ...tx,
    $transaction: (work: any) => {
      const result = chain.then(() => work(tx));
      chain = result.catch(() => undefined);
      return result;
    },
  };
  const domain: any = {
    review: jest.fn().mockResolvedValue({ snapshot: 'before' }),
    execute: jest
      .fn()
      .mockResolvedValue({ message: 'Đã cập nhật', affected: 1 }),
  };
  return { row, domain, prisma, service: new AiActionsService(prisma, domain) };
}
describe('AI action approval boundary', () => {
  it('retries PostgreSQL serialization errors wrapped by Prisma raw queries', async () => {
    const { service, domain, prisma } = setup();
    const original = prisma.$transaction;
    jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValueOnce({ code: 'P2010', meta: { code: '40001' } })
      .mockImplementation(original);
    expect(
      (await runWithTenant(accountId, () => service.confirm(id))).status,
    ).toBe('succeeded');
    expect(domain.execute).toHaveBeenCalledTimes(1);
  });

  it('recognizes adapter-wrapped SQLSTATE and bounds retries', async () => {
    const { service, prisma } = setup();
    const error = {
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: { originalCode: '40001', kind: 'TransactionWriteConflict' },
        },
      },
    };
    const call = jest.spyOn(prisma, '$transaction').mockRejectedValue(error);
    await expect(
      runWithTenant(accountId, () => service.confirm(id)),
    ).rejects.toEqual(error);
    expect(call).toHaveBeenCalledTimes(3);
  });
  it('executes concurrent confirmations once and returns the stored result', async () => {
    const { service, domain } = setup();
    const [a, b] = await runWithTenant(accountId, () =>
      Promise.all([service.confirm(id), service.confirm(id)]),
    );
    expect(domain.execute).toHaveBeenCalledTimes(1);
    expect(a.status).toBe('succeeded');
    expect(b.result?.affected).toBe(1);
  });
  it('commits stale status without applying a changed target', async () => {
    const { service, domain, row } = setup();
    domain.review.mockResolvedValue({ snapshot: 'after' });
    await expect(
      runWithTenant(accountId, () => service.confirm(id)),
    ).rejects.toMatchObject({ status: 409 });
    expect(row.status).toBe('stale');
    expect(domain.execute).not.toHaveBeenCalled();
  });
  it('does not execute expired actions', async () => {
    const { service, domain, row } = setup();
    row.expiresAt = new Date(0);
    await expect(
      runWithTenant(accountId, () => service.confirm(id)),
    ).rejects.toMatchObject({ status: 409 });
    expect(row.status).toBe('expired');
    expect(domain.execute).not.toHaveBeenCalled();
  });
  it('returns 404 for another account without disclosing preview', async () => {
    const { service, domain } = setup();
    await expect(
      runWithTenant('20000000-0000-4000-8000-000000000002', () =>
        service.confirm(id),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(domain.execute).not.toHaveBeenCalled();
  });
  it('never executes cancelled actions', async () => {
    const { service, domain } = setup();
    await runWithTenant(accountId, () => service.cancel(id));
    await expect(
      runWithTenant(accountId, () => service.confirm(id)),
    ).rejects.toMatchObject({ status: 409 });
    expect(domain.execute).not.toHaveBeenCalled();
  });
});
