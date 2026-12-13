/** @vitest-environment jsdom */
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Table, TableBody, TableHead, Th } from './table';

afterEach(cleanup);

it('renders a real table with column headers inside a horizontally scrollable wrapper', () => {
  render(
    <Table>
      <TableHead>
        <tr>
          <Th>Name</Th>
        </tr>
      </TableHead>
      <TableBody>
        <tr>
          <td>Ada</td>
        </tr>
      </TableBody>
    </Table>,
  );

  expect(screen.getByRole('columnheader', { name: 'Name' }).getAttribute('scope')).toBe('col');
  expect(screen.getByRole('table').parentElement?.className).toContain('overflow-x-auto');
});
