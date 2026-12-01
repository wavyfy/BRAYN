import { describe, expect, it } from 'vitest';
import { canViewAutomations, canViewCustomers } from './access';

describe('route access used to hide links', () => {
  it.each([
    ['owner', true, true],
    ['admin', true, true],
    ['marketing', false, true],
    ['analyst', false, true],
    ['support', false, false],
    ['unknown', false, false],
    [undefined, false, false],
  ])('%s: customers %s, automations %s', (role, customers, automations) => {
    expect(canViewCustomers(role)).toBe(customers);
    expect(canViewAutomations(role)).toBe(automations);
  });
});
