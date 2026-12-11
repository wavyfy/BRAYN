import { afterEach, describe, expect, it } from 'vitest';
import { byokUiEnabled } from './byok-ui';

const original = process.env.BRAYN_BYOK_UI;
afterEach(() => {
  if (original === undefined) delete process.env.BRAYN_BYOK_UI;
  else process.env.BRAYN_BYOK_UI = original;
});

describe('byokUiEnabled', () => {
  it('is off unless explicitly set to "true"', () => {
    delete process.env.BRAYN_BYOK_UI;
    expect(byokUiEnabled()).toBe(false);
    for (const value of ['', '1', 'TRUE', 'yes', 'false']) {
      process.env.BRAYN_BYOK_UI = value;
      expect(byokUiEnabled()).toBe(false);
    }
    process.env.BRAYN_BYOK_UI = 'true';
    expect(byokUiEnabled()).toBe(true);
  });
});
