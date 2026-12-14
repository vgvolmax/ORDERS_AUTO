import { test, expect, type Page } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import * as XLSX from 'xlsx';
import { resolve } from 'node:path';
import { createProposal, prepareAcceptedChange, prepareOrderRecalculation } from '../../src/app/rebalanceActions';
import { derive } from '../../src/app/selectors';
import { workspaceFromState } from '../../src/app/workspaceSession';
import { payloadHeaderId, readPayload, seedPayload, type DocSummary, type SeedRecord, type WorkingDocumentBridge } from '../../src/appbox/documentValue';
import { historyOrderKey, type InvoiceHistoryDocument, type InvoiceHistoryRecord } from '../../src/domain/invoiceHistory';
import { invoiceOrderRowId } from '../../src/domain/invoices';
import { seedSupplierAssignments } from '../../src/domain/supplierAssignments';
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

async function boot(page: Page, initialState: ReturnType<typeof initial>, mode: {
  view?: boolean;
  corruptArchive?: boolean;
  shapeError?: boolean;
  archives?: number;
  failInvoiceHeader?: boolean;
  failExportMarker?: boolean;
  watchWork?: boolean;
  requestOpen?: (id: string) => Promise<{ documentId: string }>;
} = {}) {
  const entries = new Map<string, Row>();
  let revision = 0;
  let opens = 0;
  let failNextWorkRead = false;
  const commandLog: Command[] = [];
  let beforeInvoiceCommand: (() => Promise<void>) | undefined;
  let beforeRead: { collection: Query['collection']; run: () => Promise<void> } | undefined;
  const archiveReads: Query['collection'][] = [];
  const healthyHistory = await seedPayload('invoices', [backupRecord(goodId)]);
  let healthyReads = 0;
  let failedInvoiceHeaders = 0;
  let discardedExportMarker = false;
  let coldReads = 0;
  let listReads = 0;
  let workHeadReads = 0;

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
  const read = async (q: Query) => {
    if (q.collection === 'work' && q.limit === 1 && !q.after) workHeadReads++;
    if (beforeRead?.collection === q.collection) {
      const { run } = beforeRead;
      beforeRead = undefined;
      await run();
    }
    if (failNextWorkRead && q.collection === 'work') {
      failNextWorkRead = false;
      throw new Error('Временный сбой связи с AppBox');
    }
    return { document: doc(), ...pageRows(q, [...entries].filter(([key]) => key.startsWith(q.collection)).map(([,row]) => row)) };
  };
  await publish(initialState);
  await page.exposeFunction('audit88read', read);
  await page.exposeFunction('audit88changes', () => ({ revision, role: doc().role, changes: [], busyFields: [] }));
  await page.exposeFunction('audit88command', async (input: Command | Command[]) => {
    const commands = Array.isArray(input) ? input : [input];
    const before = beforeInvoiceCommand;
    if (commands.some(c => c.collection === 'invoices') && before) {
      beforeInvoiceCommand = undefined;
      await before();
    }
    commandLog.push(...commands);
    if (mode.failInvoiceHeader && commands.some(c => c.collection === 'invoices' && c.recordId === payloadHeaderId) &&
        failedInvoiceHeaders < 2) {
      failedInvoiceHeaders++;
      throw Error('Temporary network timeout');
    }
    if (mode.failExportMarker && !discardedExportMarker && commands.some(c => c.collection === 'work' && c.recordId === payloadHeaderId)) {
      discardedExportMarker = true;
      return {revision:-1};
    }
    if (mode.view) throw Error('Read-only test document');
    for (const command of commands) {
      const row = entries.get(command.collection + command.recordId);
      if (command.kind === 'insert') expect(row).toBeUndefined();
      else if (command.generation !== row?.generation || row.revision !==
        (command.kind === 'delete' ? command.baseRevision : command.fields[0]!.baseRevision)) return {revision:-1};
    }
    revision++;
    for (const command of commands) {
      if (command.kind === 'delete') entries.delete(command.collection + command.recordId);
      else put({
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
  await page.exposeFunction('audit102openSession', (documentId: string) => mode.requestOpen?.(documentId) ?? {documentId});
  await page.exposeFunction('audit88create', () => { opens++; return { document:doc(), replayed:false }; });
  await page.addInitScript(({ team, watchWork }) => {
    const client = window as unknown as Record<string, unknown>;
    type Api = WorkingDocumentBridge;
    const read = client.audit88read as Api['read'];
    const command = async (input: Command | Command[]) => {
      const response = await (client.audit88command as (ops: Command | Command[]) => Promise<{revision: number}>)(input);
      if (response.revision === -1) throw Object.assign(new Error('Рабочий документ изменился'), {status:409,code:'FIELD_REVISION_CHANGED'});
      return response;
    };
    const addresses = new Map<string, Query['collection']>();
    const prepareBatch: NonNullable<Api['prepareBatch']> = ({updates = [], inserts = [], deletes = []}) => {
      const commands: Command[] = [];
      for (const {edit, value} of updates) commands.push({
        kind:'update', commandId:crypto.randomUUID(), collection:addresses.get(edit.token)!,
        recordId:edit.record.id, generation:edit.record.generation,
        fields:[{field:'payload',value,baseRevision:edit.record.revision,leaseToken:edit.token}],
      });
      for (const row of inserts) commands.push({...row,kind:'insert',commandId:crypto.randomUUID()});
      for (const row of deletes) commands.push({...row,kind:'delete',commandId:crypto.randomUUID()});
      let pending = false;
      const send = async () => {
        try {
          const receipt = await command(commands);
          pending = false;
          return receipt;
        } catch (error) {
          pending = (error as {code?:string}).code !== 'FIELD_REVISION_CHANGED';
          throw error;
        }
      };
      return { get pending() { return pending; }, save:send, retrySave:send };
    };
    const beginEdit: NonNullable<Api['beginEdit']> = async ({collection, recordId, field, generation}) => {
      const row = (await read({ collection })).records.find(item => item.id === recordId)!;
      const token = crypto.randomUUID();
      addresses.set(token, collection);
      let pending: Parameters<Api['command']>[0] | undefined;
      const send = async () => {
        try {
          const receipt = await command(pending!);
          pending = undefined;
          return receipt;
        } catch (error) {
          if ((error as { code?: string }).code === 'FIELD_REVISION_CHANGED') pending = undefined;
          throw error;
        }
      };
      return {
        record: row, token, get pending() { return Boolean(pending); },
        save(value) {
          pending = {kind: 'update', commandId: crypto.randomUUID(), collection, recordId, generation,
            fields: [{field, value, baseRevision: row.fieldRevisions.payload!, leaseToken: token}]};
          return send();
        },
        retrySave: send,
        async cancel() {}, finish() {},
      };
    };
    Object.defineProperty(window, 'AppBoxWorkingDocument', { value: {
      read, command, prepareBatch, beginEdit, editField: async () => ({}), changes: client.audit88changes,
      ...(watchWork && { watchChanges: () => ({ stop() {}, async refresh() {} }) }),
      source: async () => { throw Object.assign(new Error(), {code:'DOCUMENT_SOURCE_UNAVAILABLE'}); },
      ...(team && {
        base:{ read:client.audit88base, command },
        listSessions:client.audit88list, readSession:client.audit88archived, openOrCreate:client.audit88create,
        openSession: async ({documentId}: {documentId:string}) => (client.audit102openSession as (id: string) => Promise<{documentId: string}>)(documentId),
      }),
    } });
  }, { team: Boolean(mode.corruptArchive), watchWork: Boolean(mode.watchWork) });
  await page.setViewportSize({width:1280,height:720});
  await page.goto(entry);
  await expect(nav(page).getByRole('button', {name:'Заказы', exact:true})).toBeVisible();
  return {
    updateArchive: () => { archiveList[0]!.updatedAt++; },
    publish, read, commandLog, archiveReads,
    workHeadReads: () => workHeadReads,
    failWorkRead: () => { failNextWorkRead = true; },
    changeRoleToView: () => { mode.view = true; },
    publishHistory: async (records: InvoiceHistoryRecord[]) => {
      const replacement = await seedPayload('invoices', records);
      revision++;
      for (const key of entries.keys()) if (key.startsWith('invoices')) entries.delete(key);
      replacement.forEach(entry => put(entry));
    },
    failedInvoiceHeaders: () => failedInvoiceHeaders,
    beforeNextRead: (collection: Query['collection'], run: () => Promise<void>) => { beforeRead = { collection, run }; },
    beforeInvoice: (before: () => Promise<void>) => { beforeInvoiceCommand = before; },
    opens: () => opens,
    healthyReads: () => healthyReads,
    coldReads: () => coldReads,
    listReads: () => listReads,
    peakReads: () => peakReads,
  };
}

for (const watchWork of [false, true]) {
  test(`limits idle AppBox work reads over 25 seconds (SDK watch=${watchWork})`, async ({ page }) => {
    const now = new Date();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 1000));
    const bridge = await boot(page, initial(), { watchWork });
    const initialHeads = bridge.workHeadReads();
    const interval = watchWork ? 8000 : 2500;
    for (let elapsed = 2500; elapsed <= 25_000; elapsed += 2500) {
      await page.clock.runFor(2500);
      if (Math.floor(elapsed / interval) !== Math.floor((elapsed - 2500) / interval))
        await expect.poll(() => bridge.workHeadReads() - initialHeads).toBe(Math.floor(elapsed / interval));
    }
    expect(bridge.workHeadReads() - initialHeads).toBe(watchWork ? 3 : 10);
  });
}

async function beginInvoice(page: Page, qty = 50) {
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await page.getByRole('checkbox', {name:`Выбрать заказ ${supplier} — Получатель`,exact:true}).check();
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
  const state = recordExport(initial());
  state.rebalance.transferPosting = {token:'peer-publishing',expiresAt:Date.now()+60_000};
  const control = await boot(page,state);
  await expect(page.getByText(/Сохраняются перемещения. Просмотр доступен/)).toBeVisible();
  await beginInvoice(page,40);
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeDisabled();
  expect(control.commandLog).toHaveLength(0);
});

async function orders(page: Page) {
  await nav(page).getByRole('button', {name:'Заказы', exact:true}).click();
}
async function history(page: Page) {
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await page.getByRole('button', {name:'История отказов',exact:true}).click();
}
test('reopening the same order from the matrix keeps the uploaded invoice', async ({page}) => {
  await boot(page,initial());
  await nav(page).getByRole('button', {name:'Счета',exact:true}).click();
  await page.getByRole('checkbox', {name:/Выбрать заказ/}).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('draft-92.xlsx', [
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1', 'A1', 'Товар для перемещения', 40, 'шт', 100,4000],
  ]));
  await expect(page.getByText('draft-92.xlsx',{exact:true})).toBeVisible();
  await orders(page);
  await page.locator('.order-cell').first().click();
  await page.getByRole('dialog',{name:'Состав заказа'}).getByRole('button',{name:'Сверить счёт'}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('checkbox', {name:/Выбрать заказ/})).toBeChecked();
  await expect(page.getByText('draft-92.xlsx',{exact:true})).toBeVisible({timeout:1800});
  await expect(page.getByRole('button',{name:'Сравнить',exact:true})).toBeEnabled();
});

test('an unchanged order preserves and exports manual corrections after a peer invoice save', async ({page}) => {
  const state = initial();
  const backend = await boot(page,state);
  await beginInvoice(page,40);
  await page.getByRole('textbox',{name:/Количество ·/}).fill('37');
  await page.evaluate(() => {
    window.addEventListener('focus', event => event.stopImmediatePropagation(), true);
  });
  const comparable = (s: typeof state) => derive(s).projection.orders.map(o=>[o.id,o.lines.map(l=>l.orderQty)]);
  const next = {...state,workspaceRevision:3};
  expect(comparable(next)).toEqual(comparable(state));
  await backend.publish(next);
  const download = page.waitForEvent('download');
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  const actual = await download;
  const xls = XLSX.read(await readFile((await actual.path())!));
  const rows = XLSX.utils.sheet_to_json(xls.Sheets[xls.SheetNames[0]!]!, {header:1});
  expect(rows[1]).toEqual(['A1','Товар для перемещения',37,'шт',100,3700]);
  await expect(page.getByRole('textbox',{name:/Количество ·/})).toHaveValue('37');

});

test('the transfer lock hides current orders while saved exports remain usable', async ({page}) => {
  const state = initial();
  state.rebalance.transferPosting = {token:'peer-publishing',expiresAt:Date.now()+60_000};
  const b = await boot(page,state);
  const lock = page.getByText(/Сохраняются перемещения. Просмотр доступен/);
  await expect(lock).toBeVisible();
  await expect(page.getByRole('button',{name:/ZIP по всей сети/})).toBeDisabled();
  await nav(page).getByRole('button',{name:'Счета',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:/Выбрать заказ/})).toHaveCount(0,{timeout:1600});
  await expect(page.getByRole('button',{name:'Сравнить',exact:true})).toBeDisabled();
  const exported = derive(state).projection.orders[0]!;
  await b.publish({...state,workspaceRevision:2,exportedOrders:[{...exported,exportedAt:checkedAt}]});
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await beginInvoice(page,40);
  await expect(page.locator('.invoice-source-summary')).toContainText('Состав из выгрузки');
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeEnabled();

});

test('a transfer lock published before polling prevents a live invoice download without losing the draft', async ({ page }) => {
  const state = initial();
  const backend = await boot(page, state);
  await beginInvoice(page, 40);
  await page.getByRole('textbox', { name: /Количество ·/ }).fill('37');
  await page.evaluate(() => {
    window.addEventListener('focus', event => event.stopImmediatePropagation(), true);
  });
  const locked = {
    ...state, workspaceRevision: 2,
    rebalance: { ...state.rebalance, transferPosting: { token: 'peer-publishing', expiresAt: Date.now() + 60_000 } },
  };
  await backend.publish(locked);
  const exportButton = page.getByRole('button', { name: 'Excel для 1С', exact: true });
  const downloads: string[] = [];
  page.on('download', file => { downloads.push(file.suggestedFilename()); });
  await exportButton.click();
  await expect(page.getByText('Сохраняются перемещения. Просмотр доступен, изменения можно внести после сохранения.', { exact: true }).first())
    .toBeVisible();
  expect(downloads).toEqual([]);

  await backend.publish({ ...state, workspaceRevision: 3 });
  await expect(page.getByRole('textbox', { name: /Количество ·/ })).toHaveValue('37');
  const download = page.waitForEvent('download');
  await exportButton.click();
  expect((await download).suggestedFilename()).toMatch(/\.xls$/);
});

test('the open modal can recover and verify an unconfirmed save', async ({page}) => {
  const backend = await boot(page,initial(),{failInvoiceHeader:true});
  await page.setViewportSize({ width: 1280, height: 600 });
  await beginInvoice(page,40);
  const dialog = await finishInvoice(page);
  await dialog.getByRole('button',{name:'Сохранить итог',exact:true}).click();
  await expect.poll(backend.failedInvoiceHeaders).toBe(2);
  await dialog.getByRole('button',{name:'Проверить сохранение',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Итог сверки сохранён в истории.',{exact:true})).toBeVisible();
  expect((await readPayload<InvoiceHistoryRecord[]>({read:backend.read},'invoices')).value).toHaveLength(1);

});

test('history requests stop while Orders is visible and resume on return', async ({page}) => {
  const backend = await boot(page,initial(),{corruptArchive:true});
  await history(page);
  await expect(page.getByText('Архивный поставщик',{exact:true})).toBeVisible();
  await orders(page);
  await expect(page.getByRole('heading',{name:'Заказы',exact:true})).toBeVisible();
  const whenLeft = backend.listReads();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(5100);
  expect(backend.listReads()).toBe(whenLeft);
  await nav(page).getByRole('button',{name:'Счета',exact:true}).click();
  await expect.poll(backend.listReads).toBeGreaterThan(whenLeft);
});

test('the open refusal details follow the current history', async ({page}) => {
  const state = initial();
  const backend = await boot(page,state,{corruptArchive:true});
  const current = backupRecord(state.workspaceId);
  await backend.publishHistory([current]);
  await history(page);
  await page.getByRole('button',{name:'Открыть заказы: Архивный поставщик',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Заказы · Архивный поставщик'});
  await expect(dialog.getByText('Полный отказ',{exact:true})).toHaveCount(2);
  await backend.publishHistory([{...current,revisions:[...current.revisions,{kind:'reopened',at:'2026-12-03T08:30:00Z'}]}]);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('summary').filter({hasText:'Незавершённые сверки (1)'})).toBeAttached();
  await expect(dialog.getByText('Полный отказ',{exact:true})).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.invoice-history').getByRole('row').filter({hasText:'Архивный поставщик'})).toHaveCount(1);
});

async function rejectExport(page: Page) {
  const downloads: string[] = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  await page.locator('.order-cell').first().click();
  const dialog = page.getByRole('dialog',{name:'Состав заказа'});
  await dialog.getByRole('button',{name:'Скачать CSV заказа',exact:true}).click();
  await expect(dialog.getByText(/Скачивание отменено/)).toBeVisible();
  expect(downloads).toEqual([]);
  await page.keyboard.press('Escape');
  return downloads;
}

test('retries a rejected export from Orders without delivering an unconfirmed file', async ({page}) => {
  const backend = await boot(page,initial(),{failExportMarker:true});
  const downloads = await rejectExport(page);
  await nav(page).getByRole('button',{name:'Перемещения',exact:true}).click();
  await orders(page);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.order-cell').first().click();
  const file = page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать CSV заказа',exact:true}).click();
  expect((await file).suggestedFilename()).toMatch(/\.csv$/);
  expect(downloads).toHaveLength(1);
  expect((await currentWork(backend)).value?.workspace.data.exportedOrders).toHaveLength(1);
});

const goTo = (page: Page, name: string) => nav(page).getByRole('button', {name, exact:true}).click();
const historyTab = (page: Page) => page.getByRole('button',{name:'История отказов',exact:true});
const currentWork = (b: Awaited<ReturnType<typeof boot>>) =>
  readPayload<{workspace:ReturnType<typeof workspaceFromState>}>({read:b.read},'work');

function archivedFile(name: string, lines: [string, string, string, number][]): InvoiceHistoryDocument {
  const file = book(name, [
    [`Поставщик: ${supplier}, ИНН 123456789012`],
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена без скидки', 'Цена со скидкой', 'Сумма со скидкой'],
    ...lines.map(([code, article, name, qty])=>[code, article, name, qty, 'шт', 100, 100, qty*100]),
  ]);
  return {name, sheets:[], base64:file.buffer.toString('base64')};
}

test('closing a shared reconciliation requires the updated bundle', async ({page}) => {
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.page = 'orders';
  const minMax = state.minMax!;
  const supplierData = state.suppliers!;
  minMax.skus.push({...minMax.skus[0]!,code:'SKU2',article:'A2',name:'Дополнительный товар'});
  minMax.branchStocks.push(...minMax.branchStocks.map(stock=>({...stock,skuCode:'SKU2'})));
  supplierData.history.push({...supplierData.history[0]!,skuCode:'SKU2',skuName:'Дополнительный товар'});
  state.supplierAssignments = seedSupplierAssignments(supplierData.history);
  const order = derive(state).projection.orders[0]!;
  expect(order.lines.map(line=>line.orderQty)).toEqual([50,50]);
  state.reviewedOrderIds = [order.id];
  const b = await boot(page,state,{corruptArchive:true});
  const recId = historyOrderKey(state.workspaceId,[order.id]);
  const position = (skuCode: string) => ({
    key:JSON.stringify([order.id,invoiceOrderRowId(skuCode,'шт')]),
    stockStatus:'BELOW_MIN' as const,
  });
  const first = archivedFile('первый.xlsx', [['SKU1','A1','Товар для перемещения',30],['SKU2','A2','Дополнительный товар',30]]);
  const second = archivedFile('дополнение.xlsx', [['SKU1','A1','Товар для перемещения',20]]);
  const company = {name:supplier,inn:'123456789012'};
  const record: InvoiceHistoryRecord = {
    id:recId,sourceId:state.workspaceId,basis:'preferred',orderIds:[order.id],orderSupplier:supplier,
    revisions:[{kind:'confirmed',at:'2026-12-03T08:00:00Z',supplier:company,documents:[first],positions:[position('SKU1')]}],
  };
  await b.publishHistory([record]);
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:`Выбрать заказ ${supplier} — Получатель`}).check();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await expect(page.getByText('первый.xlsx',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Сравнить',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Результат сверки',exact:true})).toBeVisible();

  await historyTab(page).click();
  await expect(page.getByText('Незавершённые сверки (1)',{exact:true})).toBeVisible();
  await b.publishHistory([{ ...record,revisions:[...record.revisions,
    {kind:'confirmed',at:'2026-12-03T08:30:00Z',supplier:company,documents:[first,second],positions:[position('SKU2')]},
  ]}]);
  await b.publish({...state,workspaceRevision:3});
  await page.getByRole('button',{name:'Обновить историю',exact:true}).click();
  await page.getByText('Незавершённые сверки (1)',{exact:true}).click();
  await expect(page.getByRole('button',{name:/1 заказов/})).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(b.listReads).toBeGreaterThanOrEqual(2);
  await page.getByRole('button',{name:'Сверка',exact:true}).click();
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await expect(page.getByText('дополнение.xlsx',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Сравнить',exact:true}).click();
  const dialog = await finishInvoice(page);
  await dialog.getByRole('button',{name:'Сохранить итог',exact:true}).click();
  await expect(page.getByText('Итог сверки сохранён в истории.',{exact:true})).toBeVisible();
  const saved = (await readPayload<InvoiceHistoryRecord[]>({read:b.read},'invoices')).value?.[0];
  const result = saved?.revisions.at(-1);
  if (result?.kind !== 'closed') throw Error('Закрытие отсутствует');
  expect(result.documents.map(file=>file.name)).toEqual(['первый.xlsx','дополнение.xlsx']);
  expect(result.orders[0]?.positions.find(pos=>pos.skuCode==='SKU1')).toMatchObject({requested:50,invoiced:50,outcome:'covered'});

});

test('the latest downloaded CSV becomes the source even with different workstation clocks', async ({page}) => {
  const state = initial();
  const order = derive(state).projection.orders[0]!;
  const oldExport = {...order,exportedAt:new Date(Date.now()+15*60*1000).toISOString(),
    totalQty:20,totalAmount:2000,
    lines:order.lines.map(line=>({...line,orderQty:20,amount:2000})),
  };
  state.exportedOrders = [oldExport];
  const b = await boot(page,state);
  await page.locator('.order-cell').first().click();
  const dialog = page.getByRole('dialog',{name:'Состав заказа'});
  const downloaded = page.waitForEvent('download');
  await dialog.getByRole('button',{name:'Скачать CSV заказа',exact:true}).click();
  const file = await downloaded;
  const csv = await readFile((await file.path())!,'utf8');
  expect(csv).toMatch(/;50;|,50,|;50\r?\n/);
  await expect.poll(async ()=>(await currentWork(b)).value?.workspace.data.exportedOrderIds).toContain(order.id);
  const saved = (await currentWork(b)).value?.workspace.data.exportedOrders?.[0];
  expect(saved?.lines[0]?.orderQty).toBe(50);
  await dialog.getByRole('button',{name:'Сверить счёт',exact:true}).click();
  await expect(page.getByText('Состав из выгрузки',{exact:true})).toBeVisible();
  await expect(page.getByRole('cell',{name:'5 000,00 ₽',exact:true})).toBeVisible();
});

test('a one-off read error allows retrying the same manual correction',async ({page})=>{
  const b = await boot(page,initial());
  await beginInvoice(page,40);
  const qty = page.getByRole('textbox',{name:/Количество ·/});
  await qty.fill('37');
  b.failWorkRead();
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  await expect(page.getByText('Временный сбой связи с AppBox',{exact:true})).toBeVisible();
  await expect(qty).toHaveValue('37',{timeout:1500});
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  const file = await downloaded;
  const xls = XLSX.read(await readFile((await file.path())!));
  const rows = XLSX.utils.sheet_to_json(xls.Sheets[xls.SheetNames[0]!]!, {header:1});
  expect(rows[1]).toEqual(['A1','Товар для перемещения',37,'шт',100,3700]);
});

test('selecting the same set leaves manual corrections alone',async ({page})=>{
  await boot(page,initial());
  await beginInvoice(page,40);
  const qty = page.getByRole('textbox',{name:/Количество ·/});
  await qty.fill('37');
  await page.getByRole('button',{name:'Показать источники',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:/Выбрать заказ/})).toBeChecked();
  const all = page.getByRole('button',{name:'Все заказы поставщика',exact:true});
  if (await all.isEnabled()) await all.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(qty).toHaveValue('37');
});

test('a rejected export cannot be retried after a downgrade to view',async ({page})=>{
  const b = await boot(page,initial(),{failExportMarker:true});
  const downloads = await rejectExport(page);
  b.changeRoleToView();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('combobox',{name:'Порог считать',exact:true})).toBeDisabled();
  await page.locator('.order-cell').first().click();
  await expect(page.getByRole('dialog',{name:'Состав заказа'}).getByText('Заказ доступен только для просмотра.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Скачать CSV заказа',exact:true})).toBeDisabled();
  expect(downloads).toEqual([]);
  expect((await currentWork(b)).value?.workspace.data.exportedOrders ?? []).toHaveLength(0);
});

test('the browser warns before a reload with an unprocessed invoice',async ({page})=>{
  await boot(page,initial());
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('draft-before-reload.xlsx', [
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1', 'A1', 'Товар для перемещения', 40, 'шт', 100,4000],
  ]));
  await expect(page.getByText('draft-before-reload.xlsx',{exact:true})).toBeVisible();
  const willWarn = await page.evaluate(() => {
    const event = new Event('beforeunload',{cancelable:true});
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(willWarn).toBe(true);
  const warning = page.waitForEvent('dialog',{timeout:1800});
  const reload = page.reload({ timeout: 3000 }).catch(() => undefined);
  const dialog = await warning;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await expect(page.getByText('draft-before-reload.xlsx',{exact:true})).toBeVisible();
  await reload;
});

test('AppBox receives an unsaved draft while invoice files only exist locally', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      AppBoxLifecycle: { register: () => () => undefined, setUiState: () => undefined },
      AppBox: {
        setDraftState({ dirty }: { dirty: boolean }) {
          document.documentElement.dataset.invoiceDraft = String(dirty);
        },
      },
    });
  });
  await boot(page, initial());
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-invoice-draft', 'false');
  await beginInvoice(page, 40);
  await expect(root).toHaveAttribute('data-invoice-draft', 'true', { timeout: 1500 });

  await page.getByRole('button', { name: 'Показать источники', exact: true }).click();
  await page.getByRole('button', { name: 'Снять выбор', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Снять выбор', exact: true }).click();
  await expect(root).toHaveAttribute('data-invoice-draft', 'false');
});

test('a failed download cannot overwrite a later export by a colleague', async ({ page }) => {
  const state = initial();
  const backend = await boot(page, state, { failExportMarker: true });
  const downloads = await rejectExport(page);
  const pendingTransfers = post(state);
  const peer = { ...pendingTransfers, ...prepareOrderRecalculation(pendingTransfers).patch, workspaceRevision: 3 };
  const newer = derive(peer).projection.orders[0]!;
  expect(newer.lines[0]?.orderQty).toBe(35);
  await backend.publish({
    ...peer, exportedOrderIds: [newer.id],
    // The later export was recorded on a computer whose clock was behind.
    exportedOrders: [{ ...newer, exportedAt: new Date(Date.now() - 15 * 60_000).toISOString() }],
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.order-cell').first()).toContainText('Выгружен');
  await page.locator('.order-cell').first().click();
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать CSV ещё раз' }).click();
  expect(await readFile(await (await file).path(), 'utf8')).toContain(';35;');
  expect(downloads).toHaveLength(1);
  expect((await currentWork(backend)).value?.workspace.data.exportedOrders?.[0]?.lines[0]?.orderQty).toBe(35);
});

function auditConfirmed(state: ReturnType<typeof initial>, documents: ReturnType<typeof archivedFile>[]): InvoiceHistoryRecord {
  const order = derive(state).projection.orders[0]!;
  return {
    id: historyOrderKey(state.workspaceId, [order.id]), sourceId: state.workspaceId,
    basis: 'preferred', orderIds: [order.id], orderSupplier: supplier,
    revisions: [{ kind:'confirmed', at:checkedAt, supplier:{name:supplier,inn:'123456789012'}, documents,
      positions:[{key:JSON.stringify([order.id,invoiceOrderRowId('SKU1','шт')]),stockStatus:'BELOW_MIN'}] }],
  };
}

function observeHostDraft(page: Page) {
  return page.addInitScript(() => {
    Object.assign(window, {
      AppBoxLifecycle: { register: () => () => undefined, setUiState: () => undefined },
      AppBox: {
        setDraftState({ dirty, pendingOperation }: { dirty:boolean; pendingOperation:boolean }) {
          document.documentElement.dataset.invoiceDraft = String(dirty);
          document.documentElement.dataset.pendingOperation = String(pendingOperation);
        },
      },
    });
  });
}

test('refreshes the saved invoice bundle before exporting to 1C', async ({page}) => {
  const state = initial(), backend = await boot(page,state);
  const local = archivedFile('основной.xlsx',[['SKU1','A1','Товар для перемещения',30]]);
  const peer = archivedFile('от коллеги.xlsx',[['SKU1','A1','Товар для перемещения',20]]);
  const first = auditConfirmed(state,[local]);
  const next = auditConfirmed(state,[local,peer]).revisions[0]!;
  await backend.publishHistory([first]);
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await page.getByRole('button',{name:'Сравнить',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Результат сверки',exact:true})).toBeVisible();
  await backend.publishHistory([{...first,revisions:[...first.revisions,{...next,at:'2026-12-03T08:30:00Z'}]}]);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  await expect(page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true})).toBeVisible({timeout:2000});
  await expect(page.locator(':focus')).toContainText('В истории обновился комплект счетов.');
  expect(downloads).toEqual([]);
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await page.getByRole('button',{name:'Сравнить',exact:true}).click();
  const correct = page.waitForEvent('download',{ timeout: 5000 });
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  const fresh = XLSX.read(await readFile((await (await correct).path())!));
  const freshRows = XLSX.utils.sheet_to_json(fresh.Sheets[fresh.SheetNames[0]!]!, {header:1});
  expect(freshRows[1]).toEqual(['A1','Товар для перемещения',50,'шт',100,5000]);
});
test('keeps unreadable archived invoices in the bundle until explicitly resolved', async ({page}) => {
  const state = initial(), backend = await boot(page,state);
  const local = archivedFile('основной.xlsx',[['SKU1','A1','Товар для перемещения',30]]);
  const damaged = {name:'дополнительный.xlsx',sheets:[],base64:Buffer.from('corrupt workbook bytes').toString('base64')};
  await backend.publishHistory([auditConfirmed(state,[local,damaged])]);
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles({
    name: local.name, mimeType, buffer: Buffer.from(local.base64,'base64'),
  });
  const load = page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true});
  await expect(load).toBeVisible();
  await load.click();
  const error = page.getByText('Не удалось открыть сохранённые счета. Скачайте их из истории и загрузите полный комплект вручную.',{exact:true});
  await expect(error).toBeVisible();
  await expect(page.getByText('дополнительный.xlsx',{exact:true})).toBeVisible({timeout:1700});
  await expect(page.getByText('основной.xlsx',{exact:true})).toBeVisible();
  const compare = page.getByRole('button',{name:'Сравнить',exact:true});
  await compare.click();
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Excel для 1С',exact:true})).toBeDisabled();
  expect((await readPayload<InvoiceHistoryRecord[]>({read:backend.read},'invoices')).value?.[0]?.revisions).toHaveLength(1);
  await page.getByRole('button',{name:'Показать источники',exact:true}).click();
  const replacement = book('дополнительный-исправлен.xlsx', [
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1','A1','Товар для перемещения',20,'шт',100,2000],
  ]);
  await page.getByRole('button',{name:'Заменить дополнительный.xlsx',exact:true}).click();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(replacement);
  await compare.click();
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeEnabled();
});
test('registers changes to the chosen sheets of an archived invoice as a draft', async ({page}) => {
  await observeHostDraft(page);
  const state = initial(), backend = await boot(page,state);
  const workbook = XLSX.utils.book_new();
  const data = (qty: number) => XLSX.utils.aoa_to_sheet([
    [`Поставщик: ${supplier}, ИНН 123456789012`],
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1','A1','Товар для перемещения',qty,'шт',100,qty*100],
  ]);
  XLSX.utils.book_append_sheet(workbook,data(30),'Основной');
  XLSX.utils.book_append_sheet(workbook,data(20),'Добавочный');
  await backend.publishHistory([auditConfirmed(state,[{
    name:'две вкладки.xlsx', sheets:['Основной'], base64:XLSX.write(workbook,{bookType:'xlsx',type:'base64'}),
  }])]);
  const open = async () => {
    await goTo(page,'Счета');
    await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
    await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  };
  await open();
  const addon = page.getByRole('checkbox',{name:/Добавочный/});
  await expect(addon).not.toBeChecked();
  await addon.check();
  await page.getByRole('button',{name:'Использовать выбранные листы',exact:true}).click();
  await expect(addon).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true',{timeout:1700});
  const beforeUnloadPrevention = await page.evaluate(() => {
    const event = new Event('beforeunload',{cancelable:true});
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(beforeUnloadPrevention).toBe(true);
});

test('retains history filters when going back to the reconciliation', async ({page}) => {
  await boot(page,initial(),{corruptArchive:true});
  await goTo(page,'Счета');
  await historyTab(page).click();
  await expect(page.getByText('Архивный поставщик',{exact:true})).toBeVisible();
  const company = page.locator('.invoice-history label').filter({hasText:'Юрлицо'}).locator('select');
  const sku = page.locator('.invoice-history label').filter({hasText:'Артикул'}).locator('select');
  const date = page.getByLabel('С даты сверки',{exact:true});
  await company.selectOption('123456789012');
  await sku.selectOption({ index:1 });
  await date.fill('01.12.2026');
  await expect(company).toHaveValue('123456789012');
  expect(await sku.inputValue()).not.toBe('');
  await expect(date).toHaveValue('01.12.2026');
  await page.getByRole('button',{name:'Сверка',exact:true}).click();
  await historyTab(page).click();
  await expect(company).toHaveValue('123456789012',{timeout:1700});
  expect(await sku.inputValue()).not.toBe('');
  await expect(date).toHaveValue('01.12.2026');
});

test('re-downloads the confirmed CSV after reload even when live quantities changed', async ({page}) => {
  await observeHostDraft(page);
  const state = initial();
  const backend = await boot(page,state);
  await page.locator('.order-cell').first().click();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать CSV заказа',exact:true}).click();
  const csv = await readFile(await (await downloaded).path(),'utf8');
  expect(csv).toContain(';50;');
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','false');
  await expect(page.locator('html')).toHaveAttribute('data-pending-operation','false');
  const transfers = post(state);
  const confirmed = (await currentWork(backend)).value!.workspace.data.exportedOrders!;
  const recalculated = { ...transfers, ...prepareOrderRecalculation(transfers).patch, workspaceRevision: 3,
    exportedOrders: confirmed };
  expect(derive(recalculated).projection.orders[0]?.lines[0]?.orderQty).toBe(35);
  await backend.publish(recalculated);
  await page.reload();
  await goTo(page,'Заказы');
  await page.locator('.order-cell').first().click();
  const again = page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать CSV последней выгрузки',exact:true}).click();
  expect(await readFile(await (await again).path(),'utf8')).toBe(csv);
  expect((await currentWork(backend)).value?.workspace.data.exportedOrders).toEqual(confirmed);
});

test('displays that an uploaded invoice is a local draft in the masthead', async ({page}) => {
  await observeHostDraft(page);
  await boot(page,initial());
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('локальный-счёт.xlsx',[
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1','A1','Товар для перемещения',40,'шт',100,4000],
  ]));
  await expect(page.getByText('локальный-счёт.xlsx',{exact:true})).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true');
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toBeVisible({timeout:1700});
});

test('blocks the 1C correction when an order changes during the shared bundle check', async ({page}) => {
  const state = initial(), backend = await boot(page,state);
  await beginInvoice(page,50);
  await page.locator('label').filter({hasText:'Режим корректировки'}).locator('select').selectOption('order');
  await expect(page.getByRole('textbox',{name:/Количество ·/})).toHaveValue('50');
  const transfers = post(state);
  const recalculated = {...transfers,...prepareOrderRecalculation(transfers).patch,workspaceRevision:3};
  recalculated.reviewedOrderIds = derive(recalculated).projection.orders.map(({id})=>id);
  expect(derive(recalculated).projection.orders[0]?.lines[0]?.orderQty).toBe(35);
  backend.beforeNextRead('invoices', () => backend.publish(recalculated));
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  await page.getByRole('button',{name:'Excel для 1С',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:/Сеанс изменился|Сеанс или история счетов изменились/})).toBeVisible({timeout:1800});
  expect(downloads).toEqual([]);
  expect((await currentWork(backend)).value?.workspace.revision).toBe(3);
});

test('blocks a 1C correction if a colleague publishes invoices while the order is checked', async ({ page }) => {
  const state = initial(), backend = await boot(page, state);
  await beginInvoice(page, 30);
  const record = auditConfirmed(state, [archivedFile('дополнение.xlsx', [['SKU1', 'A1', 'Товар для перемещения', 20]])]);
  backend.beforeNextRead('work', () => backend.publishHistory([record]));

  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  const excel = page.getByRole('button', { name: 'Excel для 1С', exact: true });
  await excel.click();
  await expect(page.getByText('Сеанс или история счетов изменились во время проверки. Повторите выгрузку.', { exact: true })).toBeVisible();
  await excel.click();
  await expect(page.getByRole('button', { name: 'Загрузить сохранённые счета', exact: true })).toBeVisible();
  await expect(excel).toBeDisabled();
  expect(downloads).toEqual([]);
});

test('finishes reading a local invoice before reopening the saved reconciliation', async ({page}) => {
  const state = initial(), backend = await boot(page,state);
  const doc = archivedFile('сохранённый.xlsx',[['SKU1','A1','Товар для перемещения',30]]);
  const confirmed = auditConfirmed(state,[doc]);
  const orderId = confirmed.orderIds[0]!;
  await backend.publishHistory([{ ...confirmed, revisions: [{
    kind:'closed', at:checkedAt, supplier:{name:supplier,inn:'123456789012'}, documents:[doc],
    orders:[{id:orderId,branch:'Получатель',exportedAt:null,positions:[{
      key:JSON.stringify([orderId,invoiceOrderRowId('SKU1','шт')]),
      skuCode:'SKU1',article:'A1',name:'Товар для перемещения',unit:'шт',requested:50,invoiced:30,
      outcome:'partial',reason:'closed',refusalAt:checkedAt,stockStatus:'BELOW_MIN',
    }]}],
  }] }]);
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await expect(page.getByRole('button',{name:'Переоткрыть сверку',exact:true})).toBeVisible();
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function() {
      const bytes = await original.call(this);
      if (this.name === 'загрузка.xlsx') await new Promise<void>((resolve) => {
        Object.assign(window,{releaseInvoice:()=>{ document.documentElement.dataset.invoiceReadCompleted='true'; resolve(); }});
      });
      return bytes;
    };
  });
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('загрузка.xlsx',[
    ['Код 1С','Артикул','Наименование','Количество','Ед.','Цена','Сумма'],
    ['SKU1','A1','Товар для перемещения',20,'шт',100,2000],
  ]));
  await expect(page.getByText('Читаем счета…',{exact:true})).toBeVisible();
  const reopen = page.getByRole('button',{name:'Переоткрыть сверку',exact:true});
  await expect(reopen).toBeDisabled({timeout:1700});
  await page.evaluate(() => Reflect.get(window,'releaseInvoice')());
  await expect(page.getByText('загрузка.xlsx',{exact:true})).toBeVisible();
  await expect(page.getByText('Читаем счета…',{exact:true})).toHaveCount(0);
  await reopen.click();
  await expect(page.getByText('сохранённый.xlsx',{exact:true})).toBeVisible();
  await expect(page.getByText('загрузка.xlsx',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Сравнить',exact:true})).toBeEnabled();
});

test('blocks 1C exports when another reconciliation already contains the order', async ({page}) => {
  const state = {...initial()};
  state.minMax = {...state.minMax!,
    branches:[...state.minMax!.branches,'Получатель 2'],
    branchStocks:[...state.minMax!.branchStocks,{skuCode:'SKU1',branch:'Получатель 2',stock:10,min:20,max:60}],
  };
  state.rebalance = {...state.rebalance,
    registry:[...state.rebalance.registry,{id:'b3',name:'Получатель 2',aliases:[],active:true}],
  };
  state.reviewedOrderIds = derive(state).projection.orders.map(({id})=>id);
  const backend = await boot(page,state);
  const [first,second] = derive(state).projection.orders;
  expect(first?.lines[0]?.orderQty).toBe(50);
  expect(second?.lines[0]?.orderQty).toBe(50);
  const record = auditConfirmed(state,[archivedFile('оба отдела.xlsx',[['SKU1','A1','Товар для перемещения',75]])]);
  record.orderIds = [first!.id,second!.id];
  record.id = historyOrderKey(state.workspaceId, record.orderIds);
  await beginInvoice(page,30);
  await backend.publishHistory([record]);
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  const excel = page.getByRole('button',{name:'Excel для 1С',exact:true});
  await excel.click();
  const correction = page.getByRole('region',{name:'Корректировка и экспорт в 1С'});
  await expect(correction.getByText('Часть заказов входит в другой комплект сверки. Откройте его из истории.',{exact:true})).toBeVisible({timeout:1700});
  await expect(excel).toBeDisabled();
  await expect(page.getByRole('button',{name:'Завершить сверку',exact:true})).toBeDisabled();
  expect(downloads).toEqual([]);
});

test('explains why a read-only employee cannot upload MIN MAX', async ({page}) => {
  const state = initial();
  state.minMaxFileName = 'отчёт-недели.xlsx';
  await boot(page,state,{view:true});
  await expect(page.getByText('AppBox · Только просмотр',{exact:true})).toBeVisible();
  await goTo(page,'Обновить MIN/MAX');
  const card = page.getByRole('region',{name:'Загрузка остатков и нормативов'});
  await expect(card.getByText('отчёт-недели.xlsx',{exact:true})).toBeVisible();
  await expect(card.getByText('Для загрузки MIN/MAX нужно право редактирования сеансов.',{exact:true})).toBeVisible({timeout:1700});
  await expect(page.getByText('В режиме просмотра доступен сохранённый отчёт MIN/MAX.',{exact:true})).toBeVisible();
  await expect(card.getByLabel('Выбрать файл Отчёт MIN/MAX')).toHaveCount(0);
});

test('asks before replacing a changed sheet selection with the saved bundle', async ({page}) => {
  const state = initial(), backend = await boot(page,state);
  const workbook = XLSX.utils.book_new();
  const data = (qty: number) => XLSX.utils.aoa_to_sheet([
    [`Поставщик: ${supplier}, ИНН 123456789012`],
    ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
    ['SKU1','A1','Товар для перемещения',qty,'шт',100,qty*100],
  ]);
  XLSX.utils.book_append_sheet(workbook,data(30),'Основной');
  XLSX.utils.book_append_sheet(workbook,data(20),'Добавочный');
  const document = {name:'два листа.xlsx',sheets:['Основной'],base64:XLSX.write(workbook,{bookType:'xlsx',type:'base64'})};
  const first = auditConfirmed(state,[document]);
  await backend.publishHistory([first]);
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  const addon = page.getByRole('checkbox',{name:/Добавочный/});
  await expect(addon).not.toBeChecked();
  await addon.check();
  await page.getByRole('button',{name:'Использовать выбранные листы',exact:true}).click();
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toBeVisible();
  const next = auditConfirmed(state,[document,archivedFile('от коллеги.xlsx',[['SKU1','A1','Товар для перемещения',5]])]).revisions[0]!;
  await backend.publishHistory([{...first,revisions:[...first.revisions,{...next,at:'2026-12-03T08:30:00Z'}]}]);
  await historyTab(page).click();
  await expect(page.getByText('Незавершённые сверки (1)',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Сверка',exact:true}).click();
  await expect(addon).toBeChecked();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/несохранённый выбор листов/)).toBeVisible({timeout:1700});
  await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
  await expect(addon).toBeChecked();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await dialog.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await expect(page.getByText('от коллеги.xlsx',{exact:true})).toBeVisible();
  await expect(addon).not.toBeChecked();
  await expect(page.getByText('Сеанс сохранён в AppBox',{exact:true})).toBeVisible();
});

test('keeps archived invoices with their own order during a delayed reopening', async ({page}) => {
  const state = {...initial()};
  state.minMax = {...state.minMax!,
    branches: [...state.minMax!.branches, 'Получатель 2'],
    branchStocks: [...state.minMax!.branchStocks, {skuCode:'SKU1',branch:'Получатель 2',stock:10,min:20,max:60}],
  };
  state.rebalance = {...state.rebalance, registry:[
    ...state.rebalance.registry,{id:'b3',name:'Получатель 2',aliases:[],active:true},
  ]};
  const source = derive(state).projection.orders.find(order=>order.branch==='Получатель')!;
  expect(derive(state).projection.orders).toHaveLength(2);
  state.reviewedOrderIds = derive(state).projection.orders.map(({id})=>id);
  const backend = await boot(page,state);
  const file = archivedFile('только-первый.xlsx',[['SKU1','A1','Товар для перемещения',30]]);
  const id = source.id;
  const record: InvoiceHistoryRecord = {
    ...auditConfirmed(state,[file]), id: historyOrderKey(state.workspaceId,[id]),orderIds:[id],
    revisions: [{kind:'closed',at:checkedAt,supplier:{name:supplier,inn:'123456789012'},documents:[file],
      orders:[{id,branch:'Получатель',exportedAt:null,positions:[{
        key:JSON.stringify([id,invoiceOrderRowId('SKU1','шт')]),
        skuCode:'SKU1',article:'A1',name:'Товар для перемещения',unit:'шт',
        requested:50,invoiced:30,outcome:'partial',reason:'closed',refusalAt:checkedAt,stockStatus:'BELOW_MIN',
      }]}],
    }],
  };
  await backend.publishHistory([record]);
  await goTo(page,'Счета');
  const first = page.getByRole('checkbox',{name:`Выбрать заказ ${supplier} — Получатель`,exact:true});
  const second = page.getByRole('checkbox',{name:`Выбрать заказ ${supplier} — Получатель 2`,exact:true});
  await first.check();
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const began = new Promise<void>(resolve => { entered = resolve; });
  backend.beforeInvoice(async () => { entered(); await paused; });
  await page.getByRole('button',{name:'Переоткрыть сверку',exact:true}).click();
  await began;
  await second.check();
  await first.uncheck();
  await expect(second).toBeChecked();
  release();
  await expect(page.getByText('Сеанс сохранён в AppBox',{exact:true})).toBeVisible();
  await expect(first).not.toBeChecked();
  await expect(second).toBeChecked();
  await expect(page.getByText('только-первый.xlsx',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Сравнить',exact:true})).toBeDisabled();
  const finalHistory = await readPayload<InvoiceHistoryRecord[]>({read:backend.read},'invoices');
  expect(finalHistory.value?.map(item=>[item.orderIds,item.revisions.at(-1)?.kind])).toEqual([[[id],'reopened']]);

  await first.check();
  await second.uncheck();
  await page.getByRole('button',{name:'Загрузить сохранённые счета',exact:true}).click();
  await expect(page.getByText('только-первый.xlsx',{exact:true})).toBeVisible();
  await second.click();
  const confirmation = page.getByRole('dialog',{name:'Удалить счета из черновика?'});
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button',{name:'Отмена',exact:true}).click();
  await expect(first).toBeChecked();
  await expect(second).not.toBeChecked();
  await expect(page.getByText('только-первый.xlsx',{exact:true})).toBeVisible();
  await second.click();
  await confirmation.getByRole('button',{name:'Изменить выбор',exact:true}).click();
  await first.uncheck();
  await expect(page.getByText('только-первый.xlsx',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Сравнить',exact:true})).toBeDisabled();
});

test('respects the order drawer basis when reopening a comparison', async ({page}) => {
  const state = initial(), order = derive(state).projection.orders[0]!;
  state.exportedOrders = [{...order,exportedAt:checkedAt,totalQty:20,totalAmount:2000,
    lines:order.lines.map(line=>({...line,orderQty:20,amount:2000})),
  }];
  await boot(page,state);
  const open = async () => {
    await goTo(page,'Заказы');
    await page.locator('.order-cell').first().click();
    const drawer = page.getByRole('dialog',{name:'Состав заказа'});
    await expect(drawer.getByText('По последней выгрузке',{exact:true})).toBeVisible();
    await drawer.getByRole('button',{name:'Сверить счёт',exact:true}).click();
  };
  const basis = page.locator('label').filter({hasText:'Версия заказов'}).locator('select');
  await open();
  await expect(basis).toHaveValue('preferred');
  await expect(page.getByRole('cell',{name:'2 000,00 ₽',exact:true})).toBeVisible();
  await basis.selectOption('current');
  await expect(page.getByRole('cell',{name:'5 000,00 ₽',exact:true})).toBeVisible();
  await open();
  await expect(basis).toHaveValue('preferred');
  await expect(page.getByRole('cell',{name:'2 000,00 ₽',exact:true})).toBeVisible();

  await basis.selectOption('current');
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('черновик.xlsx', [
    ['Код 1С','Артикул','Наименование','Количество','Ед.','Цена','Сумма'],
    ['SKU1','A1','Товар для перемещения',20,'шт',100,2000],
  ]));
  await expect(page.getByText('черновик.xlsx',{exact:true})).toBeVisible();
  await open();
  const confirmation = page.getByRole('dialog',{name:'Сменить версию заказов?'});
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button',{name:'Остаться',exact:true}).click();
  await page.getByRole('dialog',{name:'Состав заказа'}).getByRole('button',{name:'Закрыть',exact:true}).click();
  await goTo(page,'Счета');
  await expect(basis).toHaveValue('current');
  await expect(page.getByText('черновик.xlsx',{exact:true})).toBeVisible();
  await open();
  await confirmation.getByRole('button',{name:'Сменить версию',exact:true}).click();
  await expect(basis).toHaveValue('preferred');
  await expect(page.getByText('черновик.xlsx',{exact:true})).toHaveCount(0);
});

test('warns about the invoice draft before restoring a previous session', async ({page}) => {
  await page.goto(entry);
  const uploadWeek = (name:string,stock:number) => page.getByLabel('Выбрать файл Отчёт MIN/MAX').setInputFiles(book(name, [
    ['Код','Артикул','Номенклатура','Количество','Минимальный остаток','Максимальный остаток','Цена'],
    ['SKU1','A1','Товар для перемещения',null,null,null,100],
    [null,null,'Получатель',stock,20,60,null],
  ]));
  await uploadWeek('прошлая-неделя.xlsx',10);
  await page.getByLabel('Выбрать файл Отчёт поставщиков').setInputFiles(book('поставщики.xlsx', [
    ['Контрагент','Код','Номенклатура','Количество','Стоимость','Ед. изм.'],
    [supplier,'SKU1','Товар для перемещения',1,100,'шт'],
  ]));
  await page.getByRole('button',{name:'Перейти к потребности',exact:true}).click();
  await goTo(page,'Обновить MIN/MAX');
  await uploadWeek('новая-неделя.xlsx',11);
  await expect(page.getByText('новая-неделя.xlsx',{exact:true}).first()).toBeVisible();
  await page.getByRole('button',{name:'Перейти к потребности',exact:true}).click();
  await goTo(page,'Заказы');
  await page.locator('.order-cell').first().click();
  await page.getByRole('switch',{name:'Заказ проверен',exact:true}).click();
  await page.getByRole('button',{name:'Сверить счёт',exact:true}).click();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('черновик-новой-недели.xlsx',[
    ['Код 1С','Артикул','Наименование','Количество','Ед.','Цена','Сумма'],
    ['SKU1','A1','Товар для перемещения',20,'шт',100,2000],
  ]));
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toBeVisible();
  await goTo(page,'Заказы');
  await goTo(page,'Счета');
  await expect(page.getByText('черновик-новой-недели.xlsx',{exact:true})).toBeVisible();
  await goTo(page,'История сеансов');
  const restore = page.getByRole('row').filter({hasText:'прошлая-неделя.xlsx'}).last()
    .getByRole('button',{name:'Восстановить',exact:true});
  await restore.click();
  const dialog = page.getByRole('dialog',{name:'Восстановить сохранённый сеанс?'});
  await expect(dialog).toContainText(/черновик сверки/i);
  await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
  await goTo(page,'Счета');
  await expect(page.getByText('черновик-новой-недели.xlsx',{exact:true})).toBeVisible();
  await goTo(page,'История сеансов');
  await restore.click();
  await dialog.getByRole('button',{name:'Восстановить копию',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await goTo(page,'Счета');
  await expect(page.getByText('черновик-новой-недели.xlsx',{exact:true})).toHaveCount(0);
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toHaveCount(0);
  await expect(page.getByText('прошлая-неделя.xlsx',{exact:true}).first()).toBeVisible();
});

test('protects unsaved transfer quantities in AppBox and on browser reload', async ({page}) => {
  await observeHostDraft(page);
  await boot(page,initial());
  const open = async () => {
    await goTo(page,'Перемещения');
    await page.getByRole('tab',{name:'Результаты',exact:true}).click();
    await page.getByRole('button',{name:/Открыть перемещение/}).first().click();
  };
  await open();
  const drawer = page.getByRole('dialog',{name:'Состав перемещения'});
  const qty = drawer.getByRole('spinbutton',{name:'Количество SKU1',exact:true});
  const original = await qty.inputValue();
  const draft = String(Number(original)-1);
  await qty.click();
  await expect(qty).toBeEditable();
  await qty.fill(draft);
  await expect(drawer.getByText('Сохраните или отмените правки количества.',{exact:true})).toBeVisible();
  await drawer.getByRole('button',{name:'Закрыть карточку',exact:true}).click();
  const discard = page.getByRole('dialog',{name:'Закрыть карточку без сохранения?'});
  await expect(discard).toBeVisible();
  await discard.getByRole('button',{name:'Продолжить редактирование',exact:true}).click();
  await expect(qty).toHaveValue(draft);
  const willWarnOnReload = () => page.evaluate(() =>
    !window.dispatchEvent(new Event('beforeunload',{cancelable:true})),
  );
  expect(await willWarnOnReload()).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true');
  await qty.press('Enter');
  await expect(drawer.getByText('Сохраните или отмените правки количества.',{exact:true})).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','false');
  expect(await willWarnOnReload()).toBe(false);
  await page.reload();
  await open();
  await expect(qty).toHaveValue(draft);
});

test('protects the invoice draft before importing a new MIN MAX from Orders', async ({page}) => {
  await page.goto(entry);
  const loadWeek = (name:string,stock:number) => page.getByLabel('Выбрать файл Отчёт MIN/MAX').setInputFiles(book(name, [
    ['Код','Артикул','Номенклатура','Количество','Минимальный остаток','Максимальный остаток','Цена'],
    ['SKU1','A1','Товар для перемещения',null,null,null,100],
    [null,null,'Получатель',stock,20,60,null],
  ]));
  await loadWeek('рабочая-неделя.xlsx',10);
  await page.getByLabel('Выбрать файл Отчёт поставщиков').setInputFiles(book('поставщики.xlsx', [
    ['Контрагент','Код','Номенклатура','Количество','Стоимость','Ед. изм.'],
    [supplier,'SKU1','Товар для перемещения',1,100,'шт'],
  ]));
  await page.getByRole('button',{name:'Перейти к потребности',exact:true}).click();
  await goTo(page,'Заказы');
  await page.locator('.order-cell').first().click();
  await page.getByRole('switch',{name:'Заказ проверен',exact:true}).click();
  await page.getByRole('button',{name:'Сверить счёт',exact:true}).click();
  await page.getByLabel('Файл счёта поставщика').setInputFiles(book('ещё-не-сверили.xlsx',[
    ['Код 1С','Артикул','Наименование','Количество','Ед.','Цена','Сумма'],
    ['SKU1','A1','Товар для перемещения',20,'шт',100,2000],
  ]));
  await page.getByRole('button',{name:'Сравнить',exact:true}).click();
  const correctionQty = page.getByRole('textbox',{name:/Количество ·/});
  await correctionQty.fill('23');
  await expect(correctionQty).toHaveValue('23');
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toBeVisible();
  await goTo(page,'Заказы');
  await goTo(page,'Обновить MIN/MAX');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await loadWeek('следующая-неделя.xlsx',11);
  const confirm = page.getByRole('dialog',{name:'Загрузить новый отчёт MIN/MAX?'});
  await expect(confirm).toContainText(/несохранённый черновик сверки/i);
  await confirm.getByRole('button',{name:'Отмена',exact:true}).click();
  await goTo(page,'Счета');
  await expect(correctionQty).toHaveValue('23');
  await page.getByRole('button',{name:'Показать источники',exact:true}).click();
  await expect(page.getByRole('region',{name:'Счета поставщика'}).getByText('ещё-не-сверили.xlsx',{exact:true})).toBeVisible();
  await goTo(page,'Обновить MIN/MAX');
  await loadWeek('следующая-неделя.xlsx',11);
  await confirm.getByRole('button',{name:'Загрузить отчёт',exact:true}).click();
  await expect(page.getByText('следующая-неделя.xlsx',{exact:true}).first()).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await goTo(page,'Счета');
  await expect(page.getByText('ещё-не-сверили.xlsx',{exact:true})).toHaveCount(0);
  await expect(correctionQty).toHaveCount(0);
  await expect(page.getByText('Черновик сверки не сохранён',{exact:true})).toHaveCount(0);
});

test('preserves the transfer draft after a colleague replaces the calculation', async ({page}) => {
  await observeHostDraft(page);
  const state = initial();
  const backend = await boot(page,state);
  await goTo(page,'Перемещения');
  await page.getByRole('tab',{name:'Результаты',exact:true}).click();
  const trigger = page.getByRole('button',{name:/Открыть перемещение/}).first();
  await trigger.click();
  const drawer = page.getByRole('dialog',{name:'Состав перемещения'});
  const qty = drawer.getByLabel('Количество SKU1',{exact:true});
  const original = await qty.inputValue();
  const draft = String(Number(original) - 1);
  await qty.click();
  await expect(qty).toBeEditable();
  const field = (await qty.boundingBox())!;
  const save = (await drawer.getByRole('button', { name: 'Сохранить · Количество SKU1', exact: true }).boundingBox())!;
  const cancel = (await drawer.getByRole('button', { name: 'Отменить · Количество SKU1', exact: true }).boundingBox())!;
  expect(field.x + field.width).toBeLessThanOrEqual(save.x);
  expect(save.x + save.width).toBeLessThanOrEqual(cancel.x);
  await qty.fill(draft);
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true');
  await expect(drawer.getByText('Сохраните или отмените правки количества.',{exact:true})).toBeVisible();
  const proposal = createProposal(state);
  expect(proposal?.runId).not.toBe(state.rebalance.proposal?.runId);
  await backend.publish({...state,workspaceRevision:state.workspaceRevision+1,rebalance:{...state.rebalance,proposal}});
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(drawer.getByText(/Перемещения уже рассчитаны заново/)).toBeVisible({timeout:6500});
  await expect(qty).toHaveValue(draft);
  await expect(qty).toHaveAttribute('readonly','');
  await expect(drawer.getByRole('button',{name:'Сохранить количество SKU1',exact:true})).toBeDisabled();
  await expect(drawer.getByRole('button',{name:'Отклонить',exact:true})).toBeDisabled();
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true');
  await drawer.getByRole('button',{name:'Закрыть карточку',exact:true}).click();
  const discard = page.getByRole('dialog',{name:'Закрыть карточку без сохранения?'});
  await discard.getByRole('button',{name:'Закрыть без сохранения',exact:true}).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','false');
  await trigger.click();
  await expect(qty).toHaveValue(original);
});

test('protects unsaved changes in the refusal dialog', async ({page}) => {
  await observeHostDraft(page);
  await boot(page,initial());
  await goTo(page,'Счета');
  await page.getByRole('checkbox',{name:/Выбрать заказ/}).check();
  await page.getByRole('button',{name:'Зафиксировать отказ без счёта',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Завершить сверку'});
  const pageCanUnload = () => page.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload',{cancelable:true})),
  );
  expect(await pageCanUnload()).toBe(true);
  await dialog.getByLabel('ИНН поставщика').fill('123456789012');
  await dialog.getByRole('combobox',{name:/Основание/}).selectOption('buyer');
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','true');
  expect(await pageCanUnload()).toBe(false);
  await dialog.getByRole('button',{name:'Сохранить итог',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-invoice-draft','false');
  expect(await pageCanUnload()).toBe(true);
  await expect(page.getByText('Итог сверки сохранён в истории.',{exact:true})).toBeVisible();
});

test('shows archive opening progress, prevents duplicate requests and allows retry', async ({page}) => {
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await boot(page,initial(),{corruptArchive:true,requestOpen:async (documentId) => {
    requests.push(documentId);
    if (requests.length > 1) return { documentId };
    await held;
    throw new Error('Временный сбой открытия');
  }});
  await goHistory(page);
  const details = page.getByRole('button',{name:'Открыть заказы: Архивный поставщик',exact:true});
  const open = page.getByRole('button',{name:'Открыть сессию «Исправный архив»',exact:true});
  await details.click();
  await open.click();
  await expect.poll(() => requests.length).toBe(1);
  const progress = page.getByText('Открываем сеанс «Исправный архив»…',{exact:true});
  await expect(progress).toBeVisible();
  await expect(open).toBeDisabled();
  expect(requests).toEqual([goodId]);
  release();
  await expect(open).toBeEnabled();
  await expect(progress).toHaveCount(0);
  await expect(page.getByText('Не удалось открыть сессию. Попробуйте ещё раз.',{exact:true})).toBeVisible();
  await open.click();
  await expect.poll(() => requests).toEqual([goodId,goodId]);
  await expect(page.getByRole('dialog',{name:'Заказы · Архивный поставщик'})).toHaveCount(0);
  await expect(page.getByText(/Не удалось открыть сессию/)).toHaveCount(0);
});

test('loss of connection leaves every exit from bulk exclusion usable', async ({ page }) => {
  const state = initial();
  state.minMax!.branchStocks[0]!.stock = 5;
  state.rebalance.proposal = null;
  const backend = await boot(page, state, { watchWork: true });
  await page.getByRole('button', { name: /^Все заказы / }).first().click();
  const open = page.getByRole('button', { name: 'Исключить SKU1 во всех подразделениях' });
  const confirmation = page.getByRole('dialog', { name: 'Исключить SKU1 из заказов?' });
  for (const exit of ['Отмена', 'Закрыть окно', 'Escape']) {
    await open.click();
    const confirm = confirmation.getByRole('button', { name: 'Исключить', exact: true });
    await expect(confirm).toBeEnabled();
    backend.failWorkRead();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(confirm).toBeDisabled();
    await expect(confirmation).toContainText('Не удалось проверить актуальность сеанса');
    if (exit === 'Escape') await page.keyboard.press('Escape');
    else await confirmation.getByRole('button', { name: exit, exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(open).toBeEnabled();
  }
  expect(backend.commandLog).toEqual([]);
});
