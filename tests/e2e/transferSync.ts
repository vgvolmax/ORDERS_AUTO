import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProposal, prepareAcceptedChange, prepareOrderRecalculation } from '../../src/app/rebalanceActions';
import { derive } from '../../src/app/selectors';
import { workspaceFromState } from '../../src/app/workspaceSession';
import { seedPayload, type WorkingDocumentBridge } from '../../src/appbox/documentValue';
import { createSupplierCatalog } from '../../src/domain/supplierCatalog';
import { rebalanceAppState } from '../fixtures/rebalanceAppState';
import { buildWorkbook } from '../fixtures/workbookBuilders';

test('a remote posting pauses live invoice export and keeps the draft when the order basis does not change', async ({ page }) => {
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.page = 'orders';
  state.reviewedOrderIds = derive(state).projection.orders.map(order => order.id);
  state.rebalance.proposal = createProposal(state);
  const catalog = createSupplierCatalog(state);
  const publish = (next: typeof state) => seedPayload('work', {
    workspace: workspaceFromState(next), files: [], catalog, catalogSource: null,
  });
  let revision = 1;
  let records = await publish(state);
  type Query = Parameters<WorkingDocumentBridge['read']>[0];
  await page.exposeFunction('readBoostDocument', (query: Query) => {
    const rows = records.filter(row => row.collection === query.collection && row.recordId > (query.after ?? ''))
      .sort((a, b) => a.recordId.localeCompare(b.recordId));
    const pageRows = rows.slice(0, query.limit);
    return {
      document: { id: state.workspaceId, title: 'Закупки', role: 'edit', revision },
      records: pageRows.map(({ recordId, values }) => ({
        id: recordId, values, generation: recordId, revision, fieldRevisions: { payload: revision },
      })),
      next: rows.length > pageRows.length ? pageRows.at(-1)!.recordId : null,
    };
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'AppBoxWorkingDocument', { value: {
      read: (window as unknown as { readBoostDocument: WorkingDocumentBridge['read'] }).readBoostDocument,
      source: async () => { throw Object.assign(new Error(), { code: 'DOCUMENT_SOURCE_UNAVAILABLE' }); },
    } });
  });
  await page.goto(pathToFileURL(resolve('dist/ORDERS_AUTO/index.html')).href);
  const nav = page.getByRole('navigation', { name: 'Основная навигация' });
  await nav.getByRole('button', { name: 'Счета', exact: true }).click();
  await page.getByRole('checkbox', { name: /Выбрать заказ/ }).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles({
    name: 'счёт.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(buildWorkbook([
      ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена без скидки', 'Цена со скидкой', 'Сумма со скидкой'],
      ['SKU1', 'A1', 'Товар для перемещения', 50, 'шт', 100, 100, 5000],
    ])),
  });
  await page.getByRole('button', { name: 'Сравнить', exact: true }).click();
  const quantity = page.getByRole('textbox', { name: /Количество ·/ });
  await quantity.fill('31');
  await nav.getByRole('button', { name: 'Заказы', exact: true }).click();
  await expect(page.getByText('Все изменения перемещений учтены', { exact: true })).toBeVisible();

  const { patch } = prepareAcceptedChange(state, { kind: 'accept', expectedRevision: 0,
    ids: [state.rebalance.proposal.transfers[0]!.sourceLineId] });
  const posted = { ...state, ...patch, workspaceRevision: 2 };
  records = await publish(posted);
  revision = 2;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: 'Пересчитать заказы' })).toBeEnabled();
  await nav.getByRole('button', { name: 'Счета', exact: true }).click();
  await expect(page.getByText(/Черновик сохранён в этом окне/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Excel для 1С', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Сравнить', exact: true })).toBeDisabled();

  const canceled = { ...posted, ...prepareAcceptedChange(posted, {
    kind: 'revoke', expectedRevision: 1, ids: [posted.rebalance.accepted[0]!.transferId],
  }).patch };
  records = await publish({
    ...canceled, ...prepareOrderRecalculation(canceled).patch, workspaceRevision: 4,
  });
  revision = 4;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(quantity).toHaveValue('31');
  await expect(page.getByRole('button', { name: 'Excel для 1С', exact: true })).toBeEnabled();
});
