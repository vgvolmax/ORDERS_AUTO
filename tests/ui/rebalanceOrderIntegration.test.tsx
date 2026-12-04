import { useState } from 'react';
import { render } from '@testing-library/react';
import { StoreContext, type Store } from '../../src/app/appStore';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import * as rebalancing from '../../src/domain/rebalancing';
import { DemandPage } from '../../src/features/demand/DemandPage';
import { SuppliersPage } from '../../src/features/suppliers/SuppliersPage';
import { OrdersPage } from '../../src/features/orders/OrdersPage';
import { RebalancingPage } from '../../src/features/rebalancing/RebalancingPage';
import { derive } from '../../src/app/selectors';
import {
  createProposal,
  prepareAcceptedChange,
} from '../../src/app/rebalanceActions';
import { appliedPosting, rebalanceAppState } from '../fixtures/rebalanceAppState';
import { renderWithStore } from './renderWithStore';
function accepted(full = false) {
  let s = rebalanceAppState();
  if (full) {
    s.minMax!.branchStocks[0]!.stock = 110;
    s.minMax!.branchStocks[1]!.stock = 60;
  }
  s.rebalance.proposal = createProposal(s);
  return {
    ...s,
    ...appliedPosting(s, {
      kind: 'accept',
      ids: [s.rebalance.proposal.transfers[0]!.sourceLineId],
      expectedRevision: 0,
    }).patch,
  };
}
it('shows effective need and status, with baseline and accepted movement in a compact popup', () => {
  const state = accepted();
  renderWithStore(<DemandPage branch="Получатель" />, state);
  const row = screen.getAllByRole('row')[1]!;
  expect(row).toHaveTextContent('35');
  expect(row).not.toHaveTextContent('Ниже MIN');
  const indicator = within(row).getByRole('button', {
    name: /Учтённые перемещения/,
  });
  expect(indicator).toHaveTextContent('Перемещения(1)');
  expect(indicator).toHaveAttribute(
    'title',
    'Перемещений учтено в потребности · 1',
  );
  fireEvent.click(
    within(row).getByRole('button', { name: /Учтённые перемещения/ }),
  );
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('50');
  expect(dialog).toHaveTextContent('35');
  expect(dialog).toHaveTextContent('15');
  expect(within(dialog).queryByText('Донор Б')).not.toBeInTheDocument();
});
it('fully covered SKU leaves supplier problems, and remains accessible among all goods', () => {
  const state = accepted(true);
  state.suppliers!.history = [];
  state.suppliers!.suppliers = [];
  const view = renderWithStore(<SuppliersPage />, state);
  expect(screen.getByRole('button', { name: 'Связи SKU1' })).toBeVisible();
  fireEvent.click(screen.getByLabelText('Есть потребность'));
  expect(screen.queryByRole('button', { name: 'Связи SKU1' })).not.toBeInTheDocument();
  view.unmount();
  renderWithStore(<DemandPage />, state);
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Показать покрытые перемещениями' }),
  );
  expect(screen.getByText('SKU1')).toBeInTheDocument();
});
it('explains a manual quantity in both order views using the same accepted basis', () => {
  const state = accepted();
  state.edits = [{ skuCode: 'SKU1', branch: 'Получатель', qty: 40 }];
  renderWithStore(<OrdersPage />, state);
  fireEvent.click(screen.getByRole('button', { name: /SKU · Готов/ }));
  fireEvent.click(screen.getByRole('button', { name: /Учтённые перемещения/ }));
  expect(
    screen.getByRole('dialog', { name: 'Учтённые перемещения' }),
  ).toHaveTextContent('Ручное количество к заказу: 40');
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
  fireEvent.click(
    screen.getByRole('button', { name: /Все заказы ИП Баранов/ }),
  );
  fireEvent.click(screen.getByRole('button', { name: /Учтённые перемещения/ }));
  expect(
    screen.getByRole('dialog', { name: 'Учтённые перемещения' }),
  ).toHaveTextContent('Ручное количество к заказу: 40');
});
it('shows movement counts in both order views before calculating popup details', () => {
  const summary = vi.spyOn(rebalancing, 'buildMovementSummary');
  try {
    renderWithStore(<OrdersPage />, accepted());
    fireEvent.click(screen.getByRole('button', { name: /SKU · Готов/ }));
    const indicator = screen.getByRole('button', { name: /Учтённые перемещения/ });
    expect(indicator).toHaveTextContent('Перемещения(1)');
    expect(summary).not.toHaveBeenCalled();
    fireEvent.click(indicator);
    expect(screen.getByRole('dialog', { name: 'Учтённые перемещения' })).toHaveTextContent('Донор А');
    expect(summary).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    fireEvent.click(screen.getByRole('button', { name: /Все заказы ИП Баранов/ }));
    expect(screen.getByRole('button', { name: /Учтённые перемещения/ })).toHaveTextContent('Перемещения(1)');
    expect(summary).toHaveBeenCalledTimes(1);
  } finally {
    summary.mockRestore();
  }
});

it('shows posted time and gates review and export until one explicit recalculation', () => {
  const initial = rebalanceAppState();
  initial.rebalance.proposal = createProposal(initial);
  const at = '2026-12-03T08:42:00.000Z';
  const state = {
    ...initial,
    ...prepareAcceptedChange(initial, {
      kind: 'accept',
      ids: [initial.rebalance.proposal.transfers[0]!.sourceLineId],
      expectedRevision: 0,
    }, at).patch,
  };
  function Harness() {
    const [current, update] = useState(state);
    return <StoreContext.Provider value={{
      state: current,
      set: (patch) => update((before) => ({ ...before, ...(typeof patch === 'function' ? patch(before) : patch) })),
    }}><OrdersPage /></StoreContext.Provider>;
  }
  render(<Harness />);
  const status = screen.getByRole('region', { name: 'Перемещения в заказах' });
  expect(status.querySelector('time')).toHaveAttribute('datetime', at);
  expect(status).toHaveTextContent('Изменения перемещений ещё не учтены в заказах');
  expect(screen.getByRole('button', { name: /ZIP по всей сети/ })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: /SKU · Готов/ }));
  expect(screen.getByRole('switch', { name: 'Заказ проверен' })).toBeDisabled();
  expect(screen.getByRole('spinbutton', { name: 'Количество SKU1' })).toBeDisabled();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(within(status).getByRole('button', { name: 'Пересчитать заказы' }));
  expect(status).toHaveTextContent('Все изменения перемещений учтены');
  expect(status.querySelectorAll('time')).toHaveLength(2);
  expect(within(status).queryByRole('button', { name: 'Пересчитать заказы' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /ZIP по всей сети/ })).toBeEnabled();
});

it('displays the latest known posting from a legacy ledger without inventing a recalculation time', () => {
  const state = accepted();
  const acceptedAt = state.rebalance.accepted[0]!.acceptedAt;
  state.rebalance = { ...state.rebalance, postedAt: undefined, ordersApplied: undefined };
  renderWithStore(<OrdersPage />, state);
  const status = screen.getByLabelText('Перемещения в заказах');
  expect(status).toHaveTextContent('Последнее известное принятие');
  expect(status.querySelector('time')).toHaveAttribute('datetime', acceptedAt);
  expect(status).toHaveTextContent('Последний пересчёт заказов · —');
});

function pendingAcceptance() {
  const initial = rebalanceAppState();
  initial.rebalance.proposal = createProposal(initial);
  return {
    ...initial,
    ...prepareAcceptedChange(initial, {
      kind: 'accept',
      ids: [initial.rebalance.proposal.transfers[0]!.sourceLineId],
      expectedRevision: 0,
    }).patch,
  };
}

it('allows retrying recalculation from Movements after a failed save', async () => {
  const state = pendingAcceptance();
  const commit = vi.fn<NonNullable<Store['commit']>>().mockRejectedValueOnce(new Error('offline'));
  function Harness() {
    const [current, update] = useState(state);
    commit.mockImplementation(async (patch) => {
      update((before) => ({ ...before, ...(typeof patch === 'function' ? patch(before) : patch) }));
    });
    const qty = derive(current).projection.orders[0]!.lines[0]!.orderQty;
    return <StoreContext.Provider value={{ state: current, set: () => undefined, commit }}>
      <RebalancingPage />
      <output aria-label="Количество к заказу">{qty}</output>
    </StoreContext.Provider>;
  }
  render(<Harness />);
  const status = screen.getByRole('region', { name: 'Перемещения в заказах' });
  const apply = within(status).getByRole('button', { name: 'Учесть принятые в заказах' });
  const quantity = screen.getByLabelText('Количество к заказу');
  expect(quantity).toHaveTextContent('50');
  fireEvent.click(apply);
  expect(await within(status).findByRole('alert')).toHaveTextContent('Сохранён предыдущий расчёт');
  expect(quantity).toHaveTextContent('50');
  expect(apply).toBeEnabled();
  fireEvent.click(apply);
  await waitFor(() => expect(quantity).toHaveTextContent('35'));
  expect(status).toHaveTextContent('Все изменения перемещений учтены');
  expect(within(status).queryByRole('button', { name: 'Учесть принятые в заказах' })).not.toBeInTheDocument();
});

it('shows the pending status to viewers and disables recalculation during a posting', () => {
  const state = pendingAcceptance();
  const shared: NonNullable<Store['shared']> = {
    editable: true,
    sessionEditable: false,
    team: 'Закупки',
    catalogReadOnly: true,
    catalogRevision: null,
    sourceConnected: false,
    sourceUnavailable: false,
    setDraft: vi.fn(),
    changeCatalog: vi.fn(),
  };
  const page = (store: Store) => <StoreContext.Provider value={store}>
    <RebalancingPage />
  </StoreContext.Provider>;
  const store = { state, set: vi.fn() };
  const { rerender } = render(page({ ...store, shared }));
  const status = screen.getByRole('region', { name: 'Перемещения в заказах' });
  const name = 'Учесть принятые в заказах';
  expect(status).toHaveTextContent('Изменения перемещений ещё не учтены в заказах');
  expect(within(status).queryByRole('button', { name })).not.toBeInTheDocument();

  rerender(page({
    ...store,
    state: { ...state, rebalance: {
      ...state.rebalance,
      transferPosting: { token: 'peer', expiresAt: Date.now() + 60_000 },
    } },
    shared: { ...shared, sessionEditable: true },
  }));
  expect(within(status).getByRole('button', { name })).toBeDisabled();

  rerender(<StoreContext.Provider value={{ ...store, state: accepted(), shared }}>
    <OrdersPage />
  </StoreContext.Provider>);
  fireEvent.click(screen.getByRole('button', { name: /SKU · Готов/ }));
  expect(screen.getByText('Заказ доступен только для просмотра.')).toBeVisible();
  expect(screen.getByRole('spinbutton', { name: 'Количество SKU1' })).toBeDisabled();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: /Все заказы ИП Баранов/ }));
  expect(screen.getByRole('spinbutton', { name: 'Количество SKU1 Получатель' })).toBeDisabled();
});
