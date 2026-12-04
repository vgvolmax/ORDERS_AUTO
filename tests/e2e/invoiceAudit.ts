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

async function boot(page: Page, initialState: ReturnType<typeof initial>, mode: { view?: boolean; corruptArchive?: boolean; shapeError?: boolean; archives?: number } = {}) {
  const entries = new Map<string, Row>();
  let revision = 0;
  let opens = 0;
  const commandLog: Command[] = [];
  let beforeInvoiceCommand: (() => Promise<void>) | undefined;
  const archiveReads: Query['collection'][] = [];
  const healthyHistory = await seedPayload('invoices', [backupRecord(goodId)]);
  let healthyReads = 0;
  let coldReads = 0;
  let listReads = 0;

  let activeReads = 0;
  let peakReads = 0;
  const damagedHistory = await seedPayload('invoices', [{
    ...backupRecord('c65e2062-e435-499a-b672-699927ee4e04'),
    revisions: [{kind:'closed', at:checkedAt, supplier:{name:'Повреждённый архив',inn:'123456789012'}, documents:[], orders:null}],
  }]);
  const archiveList = Array.from({length: mode.archives ?? 0}, (_, i) => ({
    id: 'bulk-' + i, title: 'Отчёт ' + i, updatedAt: i,
  }));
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
  await page.exposeFunction('audit88command', async (command: Command) => {
    const before = beforeInvoiceCommand;
    if (command.collection === 'invoices' && before) {
      beforeInvoiceCommand = undefined;
      await before();
    }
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
  await page.exposeFunction('audit88list', () => {
    listReads++;
    return {
      items: [
        { id: initialState.workspaceId, title: 'Текущая неделя', updatedAt: Date.now() },
        { id: goodId, title: 'Исправный архив', updatedAt: 25 },
        { id: badId, title: 'Старый сеанс', updatedAt: 15 },
        ...archiveList,
      ],
      next: null,
    };
  });
  await page.exposeFunction('audit88archived', async (q: Query & {documentId: string}) => {
    if (q.documentId === goodId) {
      if (q.collection === 'invoices') healthyReads++;
      const rows = healthyHistory.filter(row=>row.collection === q.collection).map(row=>({
        id:row.recordId, generation:row.recordId, values:row.values, revision:1, fieldRevisions:{payload:1},
      }));
      return {document:{...doc(goodId),revision:1},...pageRows(q,rows)};
    }
    if (q.documentId.startsWith('bulk-')) {
      coldReads++;
      peakReads = Math.max(peakReads, ++activeReads);
      await new Promise(resolve => setTimeout(resolve, 80));
      activeReads--;
      return {document:doc(q.documentId),records:[],next:null};
    }
    if (q.documentId !== badId) return read(q);
    archiveReads.push(q.collection);
    if (mode.shapeError && q.collection === 'invoices') return {document:doc(badId), ...pageRows(q, damagedHistory.map(row => ({
      id:row.recordId, generation:row.recordId, values:row.values, revision:1, fieldRevisions:{payload:1},
    })))};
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
  return {
    updateArchive: () => { archiveList[0]!.updatedAt++; },
    publish, read, commandLog, archiveReads,
    beforeInvoice: (before: () => Promise<void>) => { beforeInvoiceCommand = before; },
    opens: () => opens,
    healthyReads: () => healthyReads,
    coldReads: () => coldReads,
    listReads: () => listReads,
    peakReads: () => peakReads,
  };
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

function recordExport(state: ReturnType<typeof initial>) {
  const exported = derive(state).projection.orders[0]!;
  state.exportedOrders = [{...exported, exportedAt:checkedAt}];
  state.exportedOrderIds = [exported.id];
  return state;
}
async function goHistory(page: Page) {
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await page.getByRole('button', {name:'История отказов',exact:true}).click();
}
test('stock status refreshed in the open closing dialog is saved for a frozen order', async ({page}) => {
  const state = recordExport(initial());
  const bridge = await boot(page,state);
  await beginInvoice(page,40);
  const dialog = await finishInvoice(page);
  await expect(dialog.getByText('Ниже MIN',{exact:true})).toBeVisible();
  const posted = post(state);
  const newer = {...posted,...prepareOrderRecalculation(posted).patch,workspaceRevision:3};
  expect(derive(newer).purchaseDemand.find(row=>row.branch==='Получатель')!.purchaseStatus).toBe('ORANGE');
  await bridge.publish(newer);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('region',{name:'Результат сверки'}).getByText('Дефицит 25–75%', {exact:true})).toBeVisible();
  await expect(dialog.getByText('Дефицит 25–75%',{exact:true})).toBeVisible({timeout:1800});
  await dialog.getByRole('button',{name:'Сохранить итог'}).click();
  await expect(page.getByText('Итог сверки сохранён в истории.',{exact:true})).toBeVisible();
  const history = (await readPayload<InvoiceHistoryRecord[]>({read:bridge.read},'invoices')).value;
  const event = history?.[0]?.revisions[0];
  expect(event?.kind).toBe('closed');
  if (event?.kind !== 'closed') throw Error('Нет сохранённого итога');
  expect(event.orders[0]?.positions[0]).toMatchObject({requested:50,invoiced:40,stockStatus:'ORANGE'});
});
test('removing the last selected order protects the uploaded invoice', async ({page}) => {
  await boot(page,initial());
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  const order = page.getByRole('checkbox', {name:/Выбрать заказ/});
  await order.check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('draft-source.xlsx', [
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1', 'A1', 'Товар для перемещения', 40, 'шт', 100,4000],
  ]));
  await expect(page.getByText('draft-source.xlsx',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Снять выбор',exact:true}).click();
  const dialog = page.getByRole('dialog', {name:'Удалить счета из черновика?'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
  await expect(order).toBeChecked();
  await expect(page.getByText('draft-source.xlsx',{exact:true})).toBeVisible();
  await page.getByRole('button', { name: 'Снять выбор', exact: true }).click();
  await dialog.getByRole('button', { name: 'Снять выбор', exact: true }).click();
  await expect(order).not.toBeChecked();
  await expect(page.getByText('draft-source.xlsx', { exact: true })).toHaveCount(0);
});
test('a parseable malformed archive preserves the healthy history and navigation', async ({page}) => {
  const errors: string[] = [];
  page.on('console', message => { if (message.text().includes('ORDERS_AUTO render failure')) errors.push(message.text()); });
  const bridge = await boot(page,initial(),{corruptArchive:true,shapeError:true});
  await goHistory(page);
  await expect(page.getByText('Архивный поставщик',{exact:true})).toBeVisible({timeout:2000});
  await expect(page.getByText(/История недоступна для сеансов/)).toContainText('Старый сеанс');
  await expect(nav(page)).toBeVisible();
  expect(bridge.healthyReads()).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
test('viewers see who can recalculate the orders', async ({page}) => {
  await boot(page,post(recordExport(initial())),{view:true});
  await expect(status(page)).toContainText('Сотрудник с правом редактирования',{timeout:1500});
  await expect(page.getByRole('button',{name:'Пересчитать заказы',exact:true})).toHaveCount(0);
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await expect(page.getByText(/Сотрудник с правом редактирования/)).toBeVisible({timeout:1500});
  await expect(page.getByRole('checkbox', {name:/Выбрать заказ/})).toBeVisible();
});
test('empty archives are read in parallel and stable sessions reuse the results', async ({page}) => {
  const count = 47;
  const control = await boot(page,initial(),{corruptArchive:true,archives:count});
  await goHistory(page);
  await expect(page.getByText('Загружаем историю отказов…',{exact:true})).toBeVisible();
  await expect(page.getByText('Архивный поставщик',{exact:true})).toBeVisible({timeout:10000});
  expect(control.coldReads()).toBe(count);
  expect(control.peakReads()).toBeGreaterThan(1);
  expect(control.peakReads()).toBeLessThanOrEqual(8);
  const loadedArchives = control.coldReads();
  await expect.poll(control.listReads,{timeout:8500}).toBeGreaterThanOrEqual(2);
  expect(control.coldReads()).toBe(loadedArchives);
  control.updateArchive();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(control.coldReads, { timeout: 8500 }).toBe(loadedArchives + 1);
});
test('a live update between invoice staging and publication prevents saving stale quantities', async ({page}) => {
  const state = initial();
  const control = await boot(page,state);
  await beginInvoice(page,40);
  const dialog = await finishInvoice(page);
  const posted = post(state);
  const changed = {...posted,...prepareOrderRecalculation(posted).patch,workspaceRevision:3};
  changed.reviewedOrderIds = derive(changed).projection.orders.map(order=>order.id);
  const liveQty = derive(changed).projection.orders[0]?.lines[0]?.orderQty;
  expect(liveQty).toBe(35);
  control.beforeInvoice(() => control.publish(changed));
  await dialog.getByRole('button',{name:'Сохранить итог'}).click();
  await expect(dialog.getByRole('alert')).toContainText(/изменил/i,{timeout:2500});
  const history = (await readPayload<InvoiceHistoryRecord[]>({read:control.read},'invoices')).value;
  expect(history).toBeNull();
});
test('units occupy a single line at both desktop widths', async ({page}) => {
  await boot(page,initial());
  await beginInvoice(page,40);
  const cell = page.getByRole('region',{name:'Результат сверки'}).getByRole('cell',{name:'шт',exact:true});
  for (const width of [1280,1440]) {
    await page.setViewportSize({width,height:720});
    const lines = await cell.evaluate(node => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      range.selectNodeContents(text);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
    expect(lines).toBe(1);
  }
});
test('invoice history is view-only while transfers are being saved', async ({page}) => {
  const state = initial();
  state.rebalance.transferPosting = {token:'peer-publishing',expiresAt:Date.now()+60_000};
  const control = await boot(page,state);
  await expect(page.getByText(/Сохраняются перемещения. Просмотр доступен/)).toBeVisible();
  await beginInvoice(page,40);
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeDisabled();
  expect(control.commandLog).toHaveLength(0);
});
