/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../../actions', () => ({
  addMember: vi.fn(),
  updateMemberRole: vi.fn(),
  removeMember: vi.fn(),
  transferOwnership: vi.fn(),
}));

import { MembersCard } from './members-card';

const members = [
  { id: 'm1', userId: 'aaaaaaaa-1111', role: 'support', createdAt: '2026-03-01T00:00:00Z' },
  { id: 'm2', userId: 'bbbbbbbb-2222', role: 'owner', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'm3', userId: 'cccccccc-3333', role: 'admin' },
];

const renderCard = (callerRole: string | undefined, currentUserId = 'bbbbbbbb-2222') =>
  render(
    <MembersCard
      workspaceId="ws_1"
      members={members}
      currentUserId={currentUserId}
      callerRole={callerRole}
    />,
  );

describe('MembersCard', () => {
  afterEach(cleanup);

  it('lists owners first, marks the current user, shows a short id and the join date when known', () => {
    renderCard('owner');
    const rows = screen.getAllByRole('listitem');

    expect(rows.map((row) => within(row).getByText(/^[a-z]{8}$/).textContent)).toEqual([
      'bbbbbbbb',
      'cccccccc',
      'aaaaaaaa',
    ]);
    expect(within(rows[0]!).getByText('You')).toBeTruthy();
    expect(within(rows[0]!).getByText(/Joined/)).toBeTruthy();
    expect(within(rows[1]!).queryByText(/Joined/)).toBeNull();
  });

  it('offers management and the add form to an owner, with the existing-user wording', () => {
    renderCard('owner');
    expect(screen.getByLabelText('BRAYN user ID')).toBeTruthy();
    expect(screen.getByText(/Email invitations are not available yet/)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Role for member aaaaaaaa' })).toBeTruthy();
    // The sole owner (the current user) has no controls.
    expect(screen.queryByRole('combobox', { name: 'Role for yourself' })).toBeNull();
  });

  it('offers the owner role in the add form to an owner but not to an admin (backend: only an owner grants ownership)', () => {
    const options = () =>
      [
        ...screen.getByLabelText('Role', { selector: '#member-role' }).querySelectorAll('option'),
      ].map((o) => (o as HTMLOptionElement).value);
    renderCard('owner');
    expect(options()).toContain('owner');
    cleanup();
    renderCard('admin');
    expect(options()).not.toContain('owner');
  });

  it('is read-only for a role that cannot manage members', () => {
    renderCard('support', 'aaaaaaaa-1111');
    expect(screen.queryByLabelText('BRAYN user ID')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });
});
