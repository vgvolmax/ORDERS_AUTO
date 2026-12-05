import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { selectInvoiceOrders } from '../../src/app/invoiceOrders';
import { workspaceFromState } from '../../src/app/workspaceSession';
import { InvoicesPage } from '../../src/features/invoices/InvoicesPage';
import { appendInvoiceHistory, loadInvoiceHistory } from '../../src/persistence/invoiceHistory';
import { saveWorkspace } from '../../src/persistence/workspaces';
import { baseState, renderWithStore } from './renderWithStore';

const supplier = 'ИП Баранов Роман Борисович';
const orderId = `Ленина\0${supplier}`;

const initialState = () => baseState({
  workspaceId: 'session-lenina', minMaxFileName: 'MINMAX.xlsx', workspaceRevision: 0,
  reviewedOrderIds: [orderId], exportedOrderIds: [orderId],
});

function uploadInvoice() {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    [`Поставщик: ${supplier}, ИНН 123456789012`],
    ['Код 1С', 'Артикул', 'Наименование', 'Количество', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1', 'A-1', 'Товар 1', 3, 'шт', 100, 300],
  ]), 'Счёт');
  const file = new File([XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })], 'invoice.xlsx');
  fireEvent.change(screen.getByLabelText('Файл счёта поставщика'), { target: { files: [file] } });
}

async function compare() {
  const compareButton = screen.getByRole('button', { name: 'Сравнить' });
  await waitFor(() => expect(compareButton).toBeEnabled());
  fireEvent.click(compareButton);
  await screen.findByRole('heading', { name: 'Результат сверки' });
}

async function saveResult() {
  const dialog = screen.getByRole('dialog', { name: 'Завершить сверку' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить итог' }));
  await screen.findByText('Итог сверки сохранён в истории.');
}

async function compareAndClose() {
  await compare();
  fireEvent.click(screen.getByRole('button', { name: 'Завершить сверку' }));
  await saveResult();
}

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

it.each([
  { route: 'inline', remount: false },
  { route: 'after reloading saved invoices', remount: true },
])('restores the recorded order basis $route when the export has different quantities', async ({ remount }) => {
  const original = initialState();
  const exported = selectInvoiceOrders(original, 'current')[0]!;
  expect(exported.lines[0]!.orderQty).toBe(7);
  const state = { ...original, edits: [{ skuCode: 'SKU1', branch: 'Ленина', qty: 3 }], exportedOrders: [exported] };
  await saveWorkspace(workspaceFromState(state), -1);
  const firstView = renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  fireEvent.change(screen.getByLabelText('Версия заказов'), { target: { value: 'current' } });
  uploadInvoice();
  await compareAndClose();
  expect((await loadInvoiceHistory())[0]).toMatchObject({
    basis: 'current',
    revisions: [{ kind: 'closed', orders: [{ positions: [{ requested: 3, invoiced: 3, outcome: 'covered' }] }] }],
  });

  firstView.unmount();
  const secondView = renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  expect(screen.getByLabelText('Версия заказов')).toHaveValue('preferred');
  fireEvent.click(await screen.findByRole('button', { name: 'Переоткрыть сверку' }));
  await screen.findByText(/Сверка переоткрыта/);
  if (remount) {
    secondView.unmount();
    renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
    expect(screen.getByLabelText('Версия заказов')).toHaveValue('preferred');
    fireEvent.click(await screen.findByRole('button', { name: 'Загрузить сохранённые счета' }));
  }
  await compareAndClose();
  expect((await loadInvoiceHistory())[0]).toMatchObject({
    basis: 'current',
    revisions: [{ kind: 'closed' }, { kind: 'reopened' }, {
      kind: 'closed', orders: [{ positions: [{ requested: 3, invoiced: 3, outcome: 'covered' }] }],
    }],
  });
});

it.each([
  { choice: 'recorded', selectedBasis: 'current', requested: 3 },
  { choice: 'manual', selectedBasis: 'preferred', requested: 7 },
])('uses the $choice order basis when refixing a reopened refusal after reload', async ({ choice, selectedBasis, requested }) => {
  const original = initialState();
  const exported = selectInvoiceOrders(original, 'current')[0]!;
  const state = { ...original, edits: [{ skuCode: 'SKU1', branch: 'Ленина', qty: 3 }], exportedOrders: [exported] };
  await saveWorkspace(workspaceFromState(state), -1);
  const firstView = renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  fireEvent.change(screen.getByLabelText('Версия заказов'), { target: { value: 'current' } });
  fireEvent.click(screen.getByRole('button', { name: 'Зафиксировать отказ без счёта' }));
  fireEvent.change(screen.getByLabelText('ИНН поставщика'), { target: { value: '123456789012' } });
  await saveResult();
  fireEvent.click(screen.getByRole('button', { name: 'Переоткрыть сверку' }));
  await screen.findByText(/Сверка переоткрыта/);
  firstView.unmount();

  renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  const basis = screen.getByLabelText('Версия заказов');
  await waitFor(() => expect(basis).toHaveValue('current'));
  if (choice === 'manual') fireEvent.change(basis, { target: { value: 'preferred' } });
  expect(screen.queryByRole('button', { name: 'Загрузить сохранённые счета' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Зафиксировать отказ без счёта' }));
  await saveResult();

  expect((await loadInvoiceHistory())[0]).toMatchObject({
    basis: selectedBasis,
    revisions: [{ kind: 'closed', documents: [] }, { kind: 'reopened' }, {
      kind: 'closed', documents: [], orders: [{ positions: [{ requested, invoiced: 0, outcome: 'full' }] }],
    }],
  });
});

it('saves an explicit refusal after the last loaded archived invoice is removed', async () => {
  const state = initialState();
  await saveWorkspace(workspaceFromState(state), -1);
  const firstView = renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  uploadInvoice();
  await compareAndClose();
  fireEvent.click(screen.getByRole('button', { name: 'Переоткрыть сверку' }));
  await screen.findByText(/Сверка переоткрыта/);
  firstView.unmount();

  renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  const load = await screen.findByRole('button', { name: 'Загрузить сохранённые счета' });
  expect(screen.queryByRole('button', { name: 'Зафиксировать отказ без счёта' })).not.toBeInTheDocument();
  fireEvent.click(load);
  fireEvent.click(await screen.findByRole('button', { name: 'Удалить счёт invoice.xlsx' }));
  expect(screen.getByRole('button', { name: 'Сравнить' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Зафиксировать отказ без счёта' }));
  await saveResult();
  expect((await loadInvoiceHistory())[0]?.revisions).toMatchObject([
    { kind: 'closed', documents: [{ name: 'invoice.xlsx' }] },
    { kind: 'reopened' },
    { kind: 'closed', documents: [], orders: [{ positions: [{ requested: 7, invoiced: 0, outcome: 'full', reason: 'confirmed' }] }] },
  ]);
});

it('cannot record a refusal without documents by deleting an unreadable archived invoice', async () => {
  const state = initialState();
  await saveWorkspace(workspaceFromState(state), -1);
  const firstView = renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  uploadInvoice();
  await compareAndClose();
  firstView.unmount();
  const [record] = await loadInvoiceHistory();
  const closed = record!.revisions[0]!;
  if (closed.kind !== 'closed') throw new Error('Missing closed reconciliation');
  await appendInvoiceHistory({ ...record!, revisions: [
    { ...closed, documents: [{ name: 'corrupt.xlsx', sheets: [], base64: btoa('corrupt workbook') }] },
    { kind: 'reopened', at: closed.at },
  ] }, 1);

  renderWithStore(<InvoicesPage initialOrderIds={[orderId]} />, state);
  fireEvent.click(await screen.findByRole('button', { name: 'Загрузить сохранённые счета' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Удалить счёт corrupt.xlsx' }));
  expect(screen.queryByRole('button', { name: 'Зафиксировать отказ без счёта' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Сравнить' })).toBeDisabled();
});
