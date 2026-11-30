import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PatchSimDto } from './patch-sim.dto';
describe('fractional MB validation', () => {
  it.each([0, 18, 17.81])('accepts valid usage %p', async (usedMB) => {
    expect(
      await validate(plainToInstance(PatchSimDto, { usedMB })),
    ).toHaveLength(0);
  });
  it.each([-1, 17.811, NaN, Infinity, '17.81'])(
    'rejects invalid usage %p',
    async (usedMB) => {
      expect(
        (await validate(plainToInstance(PatchSimDto, { usedMB }))).some(
          (error) => error.property === 'usedMB',
        ),
      ).toBe(true);
    },
  );
});
