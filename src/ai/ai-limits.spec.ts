import { AiLimits } from './ai-limits';
describe('AI runtime limits', () => {
  it('limits one active turn per account without blocking other accounts', () => {
    const limits = new AiLimits();
    const release = limits.acquire('a');
    expect(() => limits.acquire('a')).toThrow();
    const other = limits.acquire('b');
    release();
    other();
    expect(() => limits.acquire('a')).not.toThrow();
  });
  it('releases capacity idempotently', () => {
    const limits = new AiLimits();
    const release = limits.acquire('a');
    release();
    release();
    const releases = ['b', 'c', 'd', 'e'].map((a) => limits.acquire(a));
    expect(() => limits.acquire('f')).toThrow();
    releases.forEach((r) => r());
  });
  it('enforces a bounded request rate across finished turns', () => {
    const limits = new AiLimits();
    for (let i = 0; i < 10; i++) limits.acquire('a')();
    expect(() => limits.acquire('a')).toThrow();
  });
});
