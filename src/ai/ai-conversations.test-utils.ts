/** A transaction-serializing Prisma double; no database or model quota is used. */
export function conversationStore() {
  const state = {
    conversations: [] as any[],
    messages: [] as any[],
    actions: [] as any[],
    inTransaction: false,
  };
  let sequence = 0;
  const nextId = () =>
    `10000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
  function matches(row: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (key === 'AND')
        return (Array.isArray(value) ? value : [value]).every((part) =>
          matches(row, part),
        );
      if (key === 'OR') return value.some((part) => matches(row, part));
      if (key === 'NOT') return !matches(row, value);
      if (value && typeof value === 'object' && !(value instanceof Date)) {
        return Object.entries(value).every(
          ([operator, target]: [string, any]) => {
            const actual = row[key];
            if (operator === 'equals')
              return JSON.stringify(actual) === JSON.stringify(target);
            if (operator === 'in') return target.includes(actual);
            if (operator === 'not') return actual !== target;
            if (operator === 'gt') return actual != null && actual > target;
            if (operator === 'gte') return actual != null && actual >= target;
            if (operator === 'lt') return actual != null && actual < target;
            if (operator === 'lte') return actual != null && actual <= target;
            throw new Error(`Unsupported where operator ${operator}`);
          },
        );
      }
      return row[key] === value;
    });
  }
  function delegate(collection: 'conversations' | 'messages' | 'actions') {
    const rows = () => state[collection];
    const findMany = async ({
      where,
      orderBy,
      skip = 0,
      take,
      select,
    }: any = {}) => {
      const found = rows().filter((row) => matches(row, where));
      const ordering = orderBy
        ? Array.isArray(orderBy)
          ? orderBy
          : [orderBy]
        : [];
      found.sort((left, right) => {
        for (const order of ordering) {
          const [key, direction] = Object.entries(order)[0];
          const value =
            left[key] < right[key] ? -1 : left[key] > right[key] ? 1 : 0;
          if (value) return direction === 'desc' ? -value : value;
        }
        return 0;
      });
      return found
        .slice(skip, take == null ? undefined : skip + take)
        .map((row) =>
          select
            ? Object.fromEntries(
                Object.keys(select)
                  .filter((key) => select[key])
                  .map((key) => [key, row[key]]),
              )
            : { ...row },
        );
    };
    return {
      findMany: jest.fn(findMany),
      findFirst: jest.fn(
        async (args: any) => (await findMany({ ...args, take: 1 }))[0] ?? null,
      ),
      count: jest.fn(
        async ({ where }: any = {}) =>
          rows().filter((row) => matches(row, where)).length,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: nextId(),
          title: 'Hội thoại mới',
          activeTurnId: null,
          leaseExpiresAt: null,
          status: 'completed',
          payload: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          lastActivityAt: new Date(),
          archivedAt: null,
          ...data,
        };
        rows().push(row);
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const found = rows().filter((row) => matches(row, where));
        found.forEach((row) =>
          Object.assign(row, data, { updatedAt: new Date() }),
        );
        return { count: found.length };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const found = rows().find((row) => matches(row, where));
        if (!found) throw new Error('Record not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return { ...found };
      }),
    };
  }
  const tx = {
    aiConversation: delegate('conversations'),
    aiMessage: delegate('messages'),
    aiAction: delegate('actions'),
    $queryRaw: jest.fn(async () => [{ id: 'account' }]),
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  let chain = Promise.resolve();
  const prisma: any = {
    ...tx,
    $transaction: jest.fn((work: any) => {
      const run = chain.then(async () => {
        const snapshot = structuredClone(state);
        state.inTransaction = true;
        try {
          return await work(tx);
        } catch (error) {
          Object.assign(state, snapshot);
          throw error;
        } finally {
          state.inTransaction = false;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    }),
  };
  return { state, prisma, tx };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
