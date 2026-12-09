/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { Dialog, useConfirm } from './dialog';

afterEach(cleanup);

function Harness({ onResult }: { onResult: (ok: boolean) => void }) {
  const { confirm, dialog } = useConfirm();
  return (
    <>
      <button
        onClick={async () =>
          onResult(
            await confirm({
              title: 'Remove it?',
              message: 'Gone for good.',
              confirmLabel: 'Remove',
              tone: 'danger',
            }),
          )
        }
      >
        Open
      </button>
      {dialog}
    </>
  );
}

function Opener({ busy, onClose }: { busy?: boolean; onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Opener</button>
      {open && (
        <Dialog
          title="Working"
          busy={busy}
          onClose={() => {
            onClose?.();
            setOpen(false);
          }}
        >
          <button>Inside</button>
        </Dialog>
      )}
    </>
  );
}

describe('useConfirm', () => {
  it('resolves true on confirm and false on Cancel, Escape and backdrop click', async () => {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />);

    for (const [close, expected] of [
      [() => fireEvent.click(screen.getByRole('button', { name: 'Remove' })), true],
      [() => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })), false],
      [() => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }), false],
      [() => fireEvent.click(screen.getByRole('dialog')), false],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
      const dialog = await screen.findByRole('dialog', { name: 'Remove it?' });
      expect(dialog.textContent).toContain('Gone for good.');
      close();
      await waitFor(() => expect(onResult).toHaveBeenLastCalledWith(expected));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(onResult).toHaveBeenCalledTimes(4);
  });

  it('puts Cancel before the confirm action so it is reached first', async () => {
    render(<Harness onResult={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const buttons = (await screen.findByRole('dialog')).querySelectorAll('button');
    expect([...buttons].map((b) => b.textContent)).toEqual(['Cancel', 'Remove']);
  });
});

describe('Dialog', () => {
  it('ignores Escape and backdrop clicks while busy', () => {
    const onClose = vi.fn();
    render(<Opener busy onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Opener' }));

    const dialog = screen.getByRole('dialog', { name: 'Working' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(dialog);

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('returns focus to the opener when it closes', () => {
    render(<Opener />);
    const opener = screen.getByRole('button', { name: 'Opener' });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
