import { expect, it } from 'vitest';

import { usageConfigSchema } from '@colanode/server/lib/config/usage';

it('still starts with the price table of the removed cost estimate', () => {
  const usage = usageConfigSchema.parse({
    warnPercent: 70,
    cloudPlans: [{ id: 'old', prices: 'in any shape' }],
  });
  expect(usage).toEqual({ warnPercent: 70, criticalPercent: 95 });
});
