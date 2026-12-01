import { isTenantModel } from '../prisma/tenant-scope';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('AI persistence tenant boundaries', () => {
  it.each(['AiConversation', 'AiMessage', 'AiAction'])(
    'scopes %s to the JWT account',
    (model) => {
      expect(isTenantModel(model)).toBe(true);
    },
  );
  it('does not default assistant data to the legacy account', () => {
    const schema = readFileSync(
      join(__dirname, '../../prisma/schema.prisma'),
      'utf8',
    );
    for (const name of ['AiConversation', 'AiMessage', 'AiAction']) {
      const body = schema.match(
        new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`),
      )?.[1];
      expect(body).toBeDefined();
      expect(body).not.toContain('0f6462cc');
    }
  });
});
