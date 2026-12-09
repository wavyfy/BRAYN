import { fireEvent, screen, within } from '@testing-library/react';

/** Click a button inside the open dialog (waits for it to mount). Test-only helper for `useConfirm` / `Dialog`. */
export async function clickInDialog(name: string | RegExp) {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name }));
}
