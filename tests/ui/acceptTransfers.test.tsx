import { useState } from 'react';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { expect, it } from 'vitest';
import { StoreContext, type StatePatch } from '../../src/app/appStore';
import { RebalancingPage } from '../../src/features/rebalancing/RebalancingPage';
import { createProposal } from '../../src/app/rebalanceActions';
import { derive } from '../../src/app/selectors';
import { rebalanceAppState } from '../fixtures/rebalanceAppState';
import { AcceptTransfersDialog } from '../../src/features/rebalancing/AcceptTransfersDialog';
export function Harness({
  initial = rebalanceAppState,
}: { initial?: typeof rebalanceAppState } = {}) {
  const [state, update] = useState(() => {
    const s = initial();
    s.rebalance.proposal = createProposal(s);
    s.rebalance.tab = 'results';
    return s;
  });
  const set = (p: StatePatch) =>
    update((s) => ({ ...s, ...(typeof p === 'function' ? p(s) : p) }));
  return (
    <StoreContext.Provider value={{ state, set, commit: async (p) => set(p) }}>
      <output aria-label="Текущая закупка">
        {derive(state).purchaseDemand.reduce((a, l) => a + l.purchaseQty, 0)}
      </output>
      <RebalancingPage />
    </StoreContext.Provider>
  );
}
it('shows the selected route, SKU count and amount in the acceptance confirmation', () => {
  render(<Harness />);
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Открыть перемещение Донор А → Получатель',
    }),
  );
  const drawer = screen.getByRole('dialog', { name: 'Состав перемещения' });
  fireEvent.click(
    within(drawer).getByRole('checkbox', { name: /Выбрать перемещение/ }),
  );
  fireEvent.click(
    within(drawer).getByRole('button', {
      name: /Провести выбранные в перемещении/,
    }),
  );
  const dialog = screen.getByRole('dialog', {
    name: 'Провести выбранные перемещения',
  });
  expect(dialog).toHaveTextContent('Отправители · Донор А');
  expect(dialog).toHaveTextContent('Получатели · Получатель');
  expect(dialog).toHaveTextContent('SKU · 1');
  expect(dialog).toHaveTextContent('Сумма по справочным ценам MIN/MAX');
  expect(dialog).toHaveTextContent('пересчитайте заказы отдельно');
});
it('summarizes multiple selected donors and keeps missing prices unknown', () => {
  const initial = () => {
    const state = rebalanceAppState();
    state.minMax!.skus[0]!.referencePrice = null;
    state.suppliers!.history[0]!.weightedUnitCost = null;
    return state;
  };
  render(<Harness initial={initial} />);
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Выбрать видимые предложения' }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Провести выбранные (2)' }),
  );
  const dialog = screen.getByRole('dialog', {
    name: 'Провести выбранные перемещения',
  });
  expect(dialog).toHaveTextContent('Отправители · Донор А, Донор Б');
  expect(dialog).toHaveTextContent('Получатели · Получатель');
  expect(dialog).toHaveTextContent('SKU · 1');
  expect(dialog).toHaveTextContent('Сумма по справочным ценам MIN/MAX · неизвестна');
  expect(dialog).toHaveTextContent('строк без цены: 2');

});
it('makes selection hidden by result filters explicit before a global acceptance', () => {
  render(<Harness />);
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Выбрать видимые предложения' }),
  );
  fireEvent.change(
    screen.getByRole('textbox', {
      name: 'Поиск по коду, артикулу, товару и маршруту',
    }),
    { target: { value: 'Донор А' } },
  );
  expect(screen.getByText('По фильтру: 1 · Скрыто фильтрами: 1')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Провести выбранные по фильтру (1)' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Провести все выбранные (2, скрыто 1)' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('Строки, скрытые фильтрами, тоже входят в эту операцию · 1');
});
it('selection is independent; accept subset, cancel dialog, accept rest, recalculate and revoke', async () => {
  render(<Harness />);
  const open = (from: string) => {
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Открыть перемещение ' + from + ' → Получатель',
      }),
    );
    return screen.getByRole('dialog', { name: 'Состав перемещения' });
  };
  let drawer = open('Донор А');
  fireEvent.click(
    within(drawer).getByRole('checkbox', { name: /Выбрать перемещение/ }),
  );
  expect(screen.getByLabelText('Текущая закупка')).toHaveTextContent('50');
  const accept = () =>
    fireEvent.click(
      within(drawer).getByRole('button', {
        name: /Провести выбранные в перемещении/,
      }),
    );
  accept();
  fireEvent.click(
    within(
      screen.getByRole('dialog', { name: 'Провести выбранные перемещения' }),
    ).getByRole('button', { name: 'Отмена' }),
  );
  expect(screen.getByLabelText('Текущая закупка')).toHaveTextContent('50');
  accept();
  let dialog = screen.getByRole('dialog', {
    name: 'Провести выбранные перемещения',
  });
  expect(dialog).toHaveTextContent('Строк к проведению · 1');
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Провести перемещения' }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText('Текущая закупка')).toHaveTextContent('50'),
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  drawer = open('Донор Б');
  fireEvent.click(
    within(drawer).getByRole('checkbox', { name: /Выбрать перемещение/ }),
  );
  accept();
  dialog = screen.getByRole('dialog', {
    name: 'Провести выбранные перемещения',
  });
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Провести перемещения' }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText('Текущая закупка')).toHaveTextContent('50'),
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(
    screen.getByRole('button', { name: 'Рассчитать перемещения' }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Рассчитать перемещения' }),
    ).toBeEnabled(),
  );
  drawer = open('Донор А');
  expect(within(drawer).getByText('Проведено')).toBeVisible();
  fireEvent.click(
    within(drawer).getByRole('button', { name: /Отменить проведение/ }),
  );
  fireEvent.click(
    within(
      screen.getByRole('dialog', { name: 'Отменить проведение перемещений' }),
    ).getByRole('button', { name: 'Отменить проведение' }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText('Текущая закупка')).toHaveTextContent('50'),
  );
});

it('summarizes a bulk posting without rendering a purchase preview and disables duplicate confirmation', () => {
  const props = {
    kind: 'accept' as const,
    count: 500,
    busy: false,
    blocked: false,
    error: '',
    onConfirm: () => undefined,
    onClose: () => undefined,
  };
  const { rerender } = render(<AcceptTransfersDialog {...props} />);
  expect(screen.getByRole('dialog')).toHaveTextContent('Строк к проведению · 500');
  expect(screen.queryAllByRole('row')).toHaveLength(0);
  rerender(<AcceptTransfersDialog {...props} busy />);
  expect(screen.getByRole('button', { name: 'Сохранение…' })).toBeDisabled();
});
