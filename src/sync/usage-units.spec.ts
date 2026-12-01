import { bytesToMB } from './usage-units';
describe('Vinaphone byte counts to binary MB', () => {
  it.each([
    [18673973, 17.81],
    ['18673973', 17.81],
    [1048576, 1],
    [1572864, 1.5],
    [500000, 0.48],
    [0, 0],
    [1, 0],
  ])('converts %p to %p with at most two decimal places', (raw, expected) => {
    expect(bytesToMB(raw)).toBe(expected);
  });
  it.each([
    null,
    undefined,
    '',
    '  ',
    'invalid',
    '0x10',
    -1,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])('keeps unknown/invalid byte value %p distinct from zero', (raw) => {
    expect(bytesToMB(raw)).toBeNull();
  });
});
