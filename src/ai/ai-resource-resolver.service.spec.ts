import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { runWithTenant } from '../prisma/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import {
  AiResolutionRequired,
  AiResourceResolverService,
} from './ai-resource-resolver.service';

describe('AI exact and suggested resource resolution', () => {
  const tenantId = randomUUID(),
    id = randomUUID();
  const row = { id, label: 'VN38', simCount: 3 };
  const make = (...responses: unknown[]) => {
    const raw = jest.fn();
    responses.forEach((r) => raw.mockResolvedValueOnce(r));
    return {
      raw,
      resolver: new AiResourceResolverService({
        $queryRaw: raw,
      } as unknown as PrismaService),
    };
  };
  const tenant = <T>(fn: () => T) => runWithTenant(tenantId, fn);
  it('prefers an exact name and retains its original label', async () => {
    const { resolver } = make([{ ...row, label: 'VN37' }]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'VN37', 'target', {
          userText: 'nhóm VN37',
          bindings: [],
        }),
      ),
    ).resolves.toEqual({
      slot: 'target',
      resource: 'groups',
      requested: 'VN37',
      id,
      label: 'VN37',
    });
  });
  it('requires selection even for a sole near match', async () => {
    const { resolver } = make([], [{ total: 1 }], [row]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'VN37', 'target', {
          userText: 'nhóm VN37',
          bindings: [],
        }),
      ),
    ).rejects.toMatchObject({
      view: {
        resource: 'groups',
        requested: 'VN37',
        status: 'pending',
        candidates: [row],
      },
    });
  });
  it.each(['VN38', id, 'VN3'])(
    'blocks an invented target or candidate UUID %s',
    async (target) => {
      const { resolver, raw } = make([row]);
      await expect(
        tenant(() =>
          resolver.resolve('groups', target, 'target', {
            userText: 'nhóm VN37',
            bindings: [],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(raw).not.toHaveBeenCalled();
    },
  );
  it('does not treat punctuation in a name as regex syntax', async () => {
    const { resolver } = make([{ ...row, label: '[VN37]+' }]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', '[VN37]+', 'target', {
          userText: 'nhóm [VN37]+',
          bindings: [],
        }),
      ),
    ).resolves.toMatchObject({ label: '[VN37]+' });
  });
  it('requires a choice for normalisation ambiguity', async () => {
    const other = { ...row, id: randomUUID(), label: 'vn37 ' };
    const { resolver } = make([{ ...row, label: 'VN37' }, other]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'vn37', 'query', {
          userText: 'VN37',
          bindings: [],
        }),
      ),
    ).rejects.toBeInstanceOf(AiResolutionRequired);
  });
  it('refuses to rank a partial sample above the name budget', async () => {
    const { resolver, raw } = make([], [{ total: 2001 }]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'VN37', 'target', {
          userText: 'VN37',
          bindings: [],
        }),
      ),
    ).rejects.toMatchObject({
      view: { candidates: [], notices: [expect.stringContaining('2000')] },
    });
    expect(raw).toHaveBeenCalledTimes(2);
  });
  it('uses diacritics for ranking only and excludes unrelated names', async () => {
    const { resolver } = make(
      [],
      [{ total: 2 }],
      [
        { ...row, label: 'Nhóm Bắc' },
        { ...row, id: randomUUID(), label: 'ZZZZZZZZZZZZZZZ' },
      ],
    );
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'Nhom Bac', 'target', {
          userText: 'Nhom Bac',
          bindings: [],
        }),
      ),
    ).rejects.toMatchObject({
      view: { candidates: [{ ...row, label: 'Nhóm Bắc' }] },
    });
  });
  it('rejects renamed or deleted frozen choices and outsider candidates', async () => {
    const view = {
      id: randomUUID(),
      resource: 'groups' as const,
      requested: 'VN37',
      slot: 'target',
      candidates: [row],
      notices: [],
      status: 'pending' as const,
    };
    const { resolver } = make([{ ...row, label: 'renamed' }]);
    await expect(
      tenant(() => resolver.verifyChoice(view, id)),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      tenant(() => resolver.verifyChoice(view, randomUUID())),
    ).rejects.toBeInstanceOf(BadRequestException);
    const deleted = make([]).resolver;
    await expect(
      tenant(() => deleted.verifyChoice(view, id)),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('preserves significant original label whitespace when verifying a choice', async () => {
    const padded = { ...row, label: 'VN38 ' };
    const view = {
      id: randomUUID(),
      resource: 'groups' as const,
      requested: 'VN37',
      slot: 'target',
      candidates: [padded],
      notices: [],
      status: 'pending' as const,
    };
    const { resolver } = make([padded]);
    await expect(
      tenant(() => resolver.verifyChoice(view, id)),
    ).resolves.toMatchObject({ label: 'VN38 ' });
  });
  it('revalidates a server binding and preserves the original request', async () => {
    const { resolver } = make([row]);
    await expect(
      tenant(() =>
        resolver.resolve('groups', 'VN37', 'target', {
          userText: 'nhóm đó',
          bindings: [
            {
              slot: 'target',
              resource: 'groups',
              requested: 'VN37',
              id,
              label: 'VN38',
            },
          ],
        }),
      ),
    ).resolves.toMatchObject({ requested: 'VN37', id, label: 'VN38' });
  });
});
