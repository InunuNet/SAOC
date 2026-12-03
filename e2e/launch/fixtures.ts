// Shared Playwright test object: every launch spec imports `test` from here so the context is
// always guarded against non-local navigation (see installLocalOnlyGuard in helpers.ts).
import { expect, test as base } from '@playwright/test';

import { installLocalOnlyGuard } from './helpers';

export const test = base.extend({
  context: async ({ context }, provide) => {
    await installLocalOnlyGuard(context);
    await provide(context);
  },
});

export { expect };
