import { describe, expect, it } from 'vitest';
import { formatAmount } from './money';

describe('formatAmount', () => {
  it.each([
    ['0', '0'],
    ['0.00', '0.00'],
    ['1200', '1,200'],
    ['1234567.5', '1,234,567.50'],
    ['99.999', '99.999'],
    ['100.10', '100.10'],
    ['-45.2', '-45.20'],
    ['007', '7'],
    ['12345678901234567890.25', '12,345,678,901,234,567,890.25'],
  ])('%s -> %s (no currency symbol, no float rounding)', (raw, expected) => {
    expect(formatAmount(raw)).toBe(expected);
  });

  it('shows a dash for missing values and leaves non-numeric text exactly as stored', () => {
    expect(formatAmount(null)).toBe('—');
    expect(formatAmount(undefined)).toBe('—');
    expect(formatAmount('')).toBe('—');
    expect(formatAmount('USD 12')).toBe('USD 12');
    expect(formatAmount('1e5')).toBe('1e5');
  });
});
