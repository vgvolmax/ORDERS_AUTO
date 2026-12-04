import { test, expect, type Page } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createProposal, prepareAcceptedChange, prepareOrderRecalculation } from '../../src/app/rebalanceActions';
import { derive } from '../../src/app/selectors';
import { workspaceFromState } from '../../src/app/workspaceSession';
import { payloadHeaderId, readPayload, seedPayload, type DocSummary, type SeedRecord, type WorkingDocumentBridge } from '../../src/appbox/documentValue';
import { historyOrderKey, type InvoiceHistoryRecord } from '../../src/domain/invoiceHistory';
import { createSupplierCatalog } from '../../src/domain/supplierCatalog';
import { sharedCatalogFromLocal } from '../../src/domain/sharedSupplierCatalog';
import { rebalanceAppState } from '../fixtures/rebalanceAppState';
import { buildWorkbook } from '../fixtures/workbookBuilders';

const entry = pathToFileURL(resolve('dist/ORDERS_AUTO/index.html')).href;
const nav = (page: Page) => page.getByRole('navigation', { name: 'Основная навигация' });
const status = (page: Page) => page.getByRole('region', { name: 'Перемещения в заказах' });
const supplier = 'ИП Баранов Роман Борисович';
const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const book = (name: string, rows: unknown[][]) => ({ name, mimeType, buffer: Buffer.from(buildWorkbook(rows)) });
const goodId = '49731f17-493a-4f2d-8be8-2e98f0ea1d77';
const checkedAt = '2026-12-03T08:00:00Z';
const backupRecord = (sourceId: string): InvoiceHistoryRecord => {
  const orderId = 'Получатель: audit sample';
  return {
    id: historyOrderKey(sourceId, [orderId]), sourceId, basis:'preferred', orderIds:[orderId], orderSupplier:'Архивный поставщик',
    revisions:[{
      kind:'closed', at:checkedAt, supplier:{name:'Архивный поставщик', inn:'123456789012'}, documents:[],
      orders:[{id:orderId, branch:'Получатель', exportedAt:null, positions:[{
        key:'item', skuCode:'SKU1', article:'A1', name:'Тестовый товар', unit:'шт',
        requested:50, invoiced:0, outcome:'full', reason:'closed', stockStatus:'BELOW_MIN', refusalAt:checkedAt,
      }]}],
    }],
  };
};
const initial = () => {
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.page = 'orders';
  state.reviewedOrderIds = derive(state).projection.orders.map(order => order.id);
  state.rebalance.proposal = createProposal(state);
  return state;
};
const post = (state: ReturnType<typeof initial>) => ({
  ...state,
  ...prepareAcceptedChange(state, {
    kind: 'accept', expectedRevision: 0, ids: [state.rebalance.proposal!.transfers[0]!.sourceLineId],
  }).patch,
  workspaceRevision: state.workspaceRevision + 1,
});

type Query = Parameters<WorkingDocumentBridge['read']>[0];
type Command = Parameters<WorkingDocumentBridge['command']>[0];
type Row = Awaited<ReturnType<WorkingDocumentBridge['read']>>['records'][number];

async function boot(page: Page, initialState: ReturnType<typeof initial>, mode: { view?: boolean; corruptArchive?: boolean } = {}) {
  const entries = new Map<string, Row>();
  let revision = 0;
  let opens = 0;
  const commandLog: Command[] = [];
  const archiveReads: Query['collection'][] = [];
  const healthyHistory = await seedPayload('invoices', [backupRecord(goodId)]);
  let healthyReads = 0;
  const catalog = createSupplierCatalog(initialState);
  if (!catalog) throw new Error('В тестовом сеансе отсутствует справочник.');
  const baseRows = await seedPayload('catalog', sharedCatalogFromLocal(catalog));
  const workspace = { id: '00f08a4d-f0a1-44db-9865-ba69aab7bfca', name: 'Закупки' };
  const doc = (id = initialState.workspaceId): DocSummary => ({
    id, title: 'Закупки', role: mode.view ? 'view' : 'edit', revision,
    ...(mode.corruptArchive && { workspace, workspaceBase: 'session' as const, workspaceSessionRole:'edit' as const }),
  });
  const put = (entry: SeedRecord) => entries.set(entry.collection + entry.recordId, {
    id: entry.recordId, generation: entry.recordId, revision,
    values: entry.values, fieldRevisions: { payload: revision },
  });
  function pageRows(query: Query, rows: Row[]) {
    const after = query.after ?? '';
    const limit = query.limit ?? 50;
    const sorted = rows.filter(row => row.id > after).sort((a,b) => a.id.localeCompare(b.id));
    return { records: sorted.slice(0,limit), next: sorted.length > limit ? sorted[limit - 1]!.id : null };
  }
  async function publish(state: ReturnType<typeof initial>) {
    const work = await seedPayload('work', {
      workspace: workspaceFromState(state), files: [], catalog, catalogSource: null,
    });
    revision++;
    for (const key of entries.keys()) if (key.startsWith('work')) entries.delete(key);
    work.forEach(entry => put(entry));
  }
  const read = async (q: Query) => ({ document: doc(), ...pageRows(q, [...entries].filter(([key]) => key.startsWith(q.collection)).map(([,row]) => row)) });
  await publish(initialState);
  await page.exposeFunction('audit88read', read);
  await page.exposeFunction('audit88command', (command: Command) => {
    commandLog.push(command);
    if (mode.view) throw Error('Read-only test document');
    const key = command.collection + command.recordId;
    const previous = entries.get(key);
    if (command.kind === 'delete') {
      expect(previous?.revision).toBe(command.baseRevision);
      revision++;
      entries.delete(key);
    } else {
      if (command.kind === 'update') expect(previous?.fieldRevisions.payload).toBe(command.fields[0]!.baseRevision);
      else expect(previous).toBeUndefined();
      revision++;
      put({
        collection: command.collection, recordId: command.recordId,
        values: command.kind === 'update' ? { payload: command.fields[0]!.value } : command.values,
      });
    }
    return { revision };
  });
  await page.exposeFunction('audit88base', (q: Query) => {
    const rows = q.collection === 'catalog' ? baseRows.map(row => ({
      id: row.recordId, generation: row.recordId, revision: 1, values: row.values, fieldRevisions: { payload: 1 },
    })) : [];
    return { document: {...doc(workspace.id), revision:1, workspaceBase:'root'}, ...pageRows(q, rows) };
  });
  const badId = 'c65e2062-e435-499a-b672-699927ee4e04';
  await page.exposeFunction('audit88list', () => ({
    items: [{ id: initialState.workspaceId, title:'Текущая неделя', updatedAt:Date.now() }, { id:goodId, title:'Исправный архив', updatedAt:25 }, { id:badId, title:'Старый сеанс', updatedAt:15 }], next:null,
  }));
  await page.exposeFunction('audit88archived', async (q: Query & {documentId: string}) => {
    if (q.documentId === goodId) {
      if (q.collection === 'invoices') healthyReads++;
      const rows = healthyHistory.filter(row=>row.collection === q.collection).map(row=>({
        id:row.recordId, generation:row.recordId, values:row.values, revision:1, fieldRevisions:{payload:1},
      }));
      return {document:{...doc(goodId),revision:1},...pageRows(q,rows)};
    }
    if (q.documentId !== badId) return read(q);
    archiveReads.push(q.collection);
    return { document:doc(badId), next:null, records:[{
      id:payloadHeaderId, generation:payloadHeaderId, revision, values:{payload:'архив повреждён'}, fieldRevisions:{payload:revision},
    }] };
  });
  await page.exposeFunction('audit88create', () => { opens++; return { document:doc(), replayed:false }; });
  await page.addInitScript((team) => {
    const client = window as unknown as Record<string, unknown>;
    Object.defineProperty(window, 'AppBoxWorkingDocument', { value: {
      read:client.audit88read, command:client.audit88command,
      source: async () => { throw Object.assign(new Error(), {code:'DOCUMENT_SOURCE_UNAVAILABLE'}); },
      ...(team && {
        base:{ read:client.audit88base, command:client.audit88command },
        listSessions:client.audit88list, readSession:client.audit88archived, openOrCreate:client.audit88create,
        openSession: async ({documentId}: {documentId:string}) => ({documentId}),
      }),
    } });
  }, Boolean(mode.corruptArchive));
  await page.setViewportSize({width:1280,height:720});
  await page.goto(entry);
  await expect(nav(page).getByRole('button', {name:'Заказы', exact:true})).toBeVisible();
  return { publish, read, commandLog, archiveReads, opens:() => opens, healthyReads:()=>healthyReads };
}

async function beginInvoice(page: Page, qty = 50) {
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await page.getByRole('checkbox', {name:`Выбрать заказ ${supplier} — Получатель`}).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('audit-invoice.xlsx', [
    [`Поставщик: ${supplier}, ИНН 123456789012`],
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена без скидки', 'Цена со скидкой', 'Сумма со скидкой'],
    ['SKU1', 'A1', 'Товар для перемещения', qty, 'шт', 100, 100, qty*100],
  ]));
  await page.getByRole('button', { name:'Сравнить', exact:true }).click();
  await expect(page.getByRole('heading', {name:'Результат сверки', exact:true})).toBeVisible();
}
const finishInvoice = async (page: Page) => {
  await page.getByRole('button', {name:'Завершить сверку',exact:true}).click();
  const dialog = page.getByRole('dialog', {name:'Завершить сверку'});
  await expect(dialog.getByLabel('ИНН поставщика')).toHaveValue('123456789012');
  return dialog;
};

test('a closing dialog opened at 50 rejects saving after the live order has recalculated to 35', async ({page}) => {
  const state = initial();
  const session = await boot(page,state);
  await beginInvoice(page);
  const dialog = await finishInvoice(page);
  const posted = post(state);
  const after = {...posted,...prepareOrderRecalculation(posted).patch,workspaceRevision:3};
  after.reviewedOrderIds = derive(after).projection.orders.map(o=>o.id);
  expect(derive(after).projection.orders[0]!.lines[0]!.orderQty).toBe(35);
  await session.publish(after);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText(/Заказы изменились или сеанс недоступен/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Сохранить итог'})).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('Состав сверки изменился');
  expect((await readPayload<InvoiceHistoryRecord[]>({read:session.read},'invoices')).value).toBeNull();
});

test('an open dialog cannot save while the live order is temporarily unavailable', async ({page}) => {
  const state = initial();
  const session = await boot(page,state);
  await beginInvoice(page, 40);
  const dialog = await finishInvoice(page);
  await dialog.getByLabel('Основание A1 · Получатель').selectOption('confirmed');
  const confirm = dialog.getByRole('button', { name: 'Зафиксировать подтверждённые отказы' });
  await expect(confirm).toBeEnabled();
  await session.publish(post(state));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText(/Изменения перемещений ещё не учтены в заказах/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Сохранить итог'})).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('Состав сверки изменился');
  await expect(confirm).toBeDisabled();
  expect(session.commandLog).toHaveLength(0);
});

test('viewers can compare and download but cannot close or restore history', async ({page}) => {
  const session = await boot(page,initial(),{view:true});
  await expect(page.getByText('AppBox · Только просмотр',{exact:true})).toBeVisible();
  await beginInvoice(page);
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'История отказов',exact:true}).click();
  await expect(page.getByRole('button',{name:'Восстановить из JSON',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Скачать всю историю JSON',exact:true})).toBeEnabled();
  expect(session.commandLog).toHaveLength(0);
});

test('the order drawer opens a saved export while transfers are pending', async ({page}) => {
  const state = initial();
  const exported = derive(state).projection.orders[0]!;
  state.exportedOrders = [{...exported,exportedAt:'2026-12-03T08:00:00Z'}];
  state.exportedOrderIds = [exported.id];
  await boot(page,post(state));
  await expect(status(page)).toContainText('Изменения перемещений ещё не учтены в заказах');
  await page.locator('.order-cell').first().click();
  const dialog = page.getByRole('dialog',{name:'Состав заказа'});
  await dialog.getByRole('button',{name:'Сверить счёт'}).click({ timeout: 3500 });
  await expect(page.getByRole('heading',{name:'Сверка счетов',exact:true})).toBeVisible();
  await beginInvoice(page);
  await expect(page.locator('.invoice-source-summary')).toContainText('Состав из выгрузки');
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeEnabled();
});

test('the invoice overview and fresh MIN MAX import skip a damaged archive', async ({page}) => {
  const control = await boot(page,initial(),{corruptArchive:true});
  await nav(page).getByRole('button',{name:'Счета',exact:true}).click();
  await page.getByRole('button',{name:'История отказов',exact:true}).click();
  await expect(page.getByRole('row').filter({hasText:'Архивный поставщик'})).toBeVisible();
  await expect(page.getByText(/История недоступна для сеансов/)).toContainText('Старый сеанс');
  expect(control.archiveReads).toContain('invoices');
  expect(control.healthyReads()).toBeGreaterThan(0);

  await nav(page).getByRole('button',{name:'Обновить MIN/MAX',exact:true}).click();
  await page.getByLabel('Выбрать файл Отчёт MIN/MAX').setInputFiles(book('new-week.xlsx', [
    ['Код','Артикул','Номенклатура','Количество','Минимальный остаток','Максимальный остаток','Цена'],
    ['SKU1','A1','Товар для перемещения',0,null,null,111],
    [null,null,'Получатель',1,5,9,null],
  ]));
  await expect.poll(control.opens).toBe(1);
  expect(control.archiveReads).toContain('work');
  await expect(page.getByText(/MIN\/MAX: Данные рабочего документа AppBox повреждены/)).toHaveCount(0);
});
