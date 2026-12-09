/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Metric, MetricStrip } from './metric';

describe('Metric', () => {
  afterEach(cleanup);

  it('keeps a large figure exactly as given while allowing wraps only after commas', () => {
    const { container } = render(
      <MetricStrip>
        <Metric label="Order value" value="9,007,199,254,740,993.10" />
      </MetricStrip>,
    );
    expect(screen.getByText('Order value')).toBeTruthy();
    expect(container.querySelector('dd')?.textContent).toBe('9,007,199,254,740,993.10');
    expect(container.querySelectorAll('wbr').length).toBe(5);
  });

  it('shows a short figure at the full size and a long one a step smaller', () => {
    const { container } = render(
      <dl>
        <Metric label="A" value="12" />
        <Metric label="B" value="1,234,567.50" />
      </dl>,
    );
    const [short, long] = [...container.querySelectorAll('dd')];
    expect(short?.className).toContain('text-[26px]');
    expect(long?.className).toContain('text-lg');
  });
});
