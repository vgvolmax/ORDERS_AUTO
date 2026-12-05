import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Dialog } from '../../src/components/Dialog';
import { AppToast } from '../../src/components/AppToast';
it('keeps the shared notification live while making the modal background inert', () => {
  function Example() {
    const [open, set] = useState(false);
    return (
      <>
        <button onClick={() => set(true)}>Открыть</button>
        <AppToast message="Сеанс сохранён" />
        {open && (
          <Dialog title="Окно" onClose={() => set(false)}>
            Содержимое
          </Dialog>
        )}
      </>
    );
  }
  const { container } = render(<Example />);
  fireEvent.click(screen.getByRole('button', { name: 'Открыть' }));
  expect(container.inert).toBe(true);
  expect((screen.getByRole('status') as HTMLElement).inert).not.toBe(true);
});
it('traps keyboard focus, isolates background, cancels with Escape and returns focus', () => {
  function Example() {
    const [open, set] = useState(false);
    return (
      <>
        <button onClick={() => set(true)}>Открыть</button>
        {open && (
          <Dialog
            title="Подтверждение"
            onClose={() => set(false)}
            actions={<button>Подтвердить</button>}
          >
            <input aria-label="Поле" />
          </Dialog>
        )}
      </>
    );
  }
  const { container } = render(<Example />);
  container.inert = false;
  const trigger = screen.getByRole('button', { name: 'Открыть' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog');
  expect(container.inert).toBe(true);
  const first = within(dialog).getByRole('button', { name: 'Закрыть окно' }),
    last = within(dialog).getByRole('button', { name: 'Подтвердить' });
  expect(first).toHaveFocus();
  last.focus();
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(first).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(container.inert).toBe(false);
});

it('restores the page and focus when confirmation closes both modal layers together', () => {
  function Example() {
    const [opened, setOpened] = useState(false);
    const [confirm, setConfirm] = useState(false);
    return <>
      <button onClick={() => setOpened(true)}>Открыть карточку</button>
      {opened && <>
        <Dialog title="Карточка" onClose={() => setOpened(false)}>
          <button onClick={() => setConfirm(true)}>Закрыть с правками</button>
        </Dialog>
        {confirm && <Dialog title="Закрыть карточку?" onClose={() => setConfirm(false)}
          actions={<button onClick={() => { setConfirm(false); setOpened(false); }}>Закрыть без сохранения</button>}>
          Правки будут отменены
        </Dialog>}
      </>}
    </>;
  }
  const { container } = render(<Example />);
  const originalOverflow = document.body.style.overflow;
  const trigger = screen.getByRole('button', { name: 'Открыть карточку' });
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть с правками' }));
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть без сохранения' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(container.inert).not.toBe(true);
  expect(document.body.style.overflow).toBe(originalOverflow);
  expect(trigger).toHaveFocus();
});
