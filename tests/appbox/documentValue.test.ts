/* @vitest-environment node */
import { describe, expect, it, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  payloadHeaderId, readPayload, readSourcePayload, readUpdatedPayload, savePayload, seedPayload,
  type Collection, type SeedRecord, type WorkingDocumentBridge,
} from '../../src/appbox/documentValue';
import { beginQuantityEdit, legacyCellPhase, quantityPayload, type QuantityAddress } from '../../src/appbox/editableCells';
import { createSupplierCatalog } from '../../src/domain/supplierCatalog';
import { OrdersDocument } from '../../src/appbox/ordersDocument';
import { createInitialState } from '../../src/app/initialState';
import { rebalanceAppState } from '../fixtures/rebalanceAppState';
import { createProposal, prepareAcceptedChange } from '../../src/app/rebalanceActions';
import { derive } from '../../src/app/selectors';
import { selectArchivedInvoiceOrders } from '../../src/app/invoiceOrders';
import { createWorkspaceSession, stateFromWorkspace, workspaceFromState } from '../../src/app/workspaceSession';
import { createAutosaveLifecycle } from '../../src/appbox/autosaveLifecycle';
import { historyOrderKey, type InvoiceHistoryRecord } from '../../src/domain/invoiceHistory';
import {
  APPBOX_JSON_LIMIT, parseSharedCatalog, sharedCatalogFromLocal, type SharedSupplierCatalog,
} from '../../src/domain/sharedSupplierCatalog';

type Command = Parameters<WorkingDocumentBridge['command']>[0];
type RecordValue = Awaited<ReturnType<WorkingDocumentBridge['read']>>['records'][number];

function problem(status: number, code: string) {
  return Object.assign(new Error(code), { status, code });
}

function memoryDocument(id = 'doc', addressable = false) {
  const rows = new Map<Collection, Map<string, RecordValue>>();
  const leases = new Map<string, string>();
  const addresses = new Map<string, Collection>();
  const leaseKey = (collection: Collection, recordId: string) => JSON.stringify([collection, recordId]);
  const receipts = new Map<string, { revision: number }>();
  let revision = 0;
  const commands: Command[] = [];
  const events: { kind: string; collection: Collection; recordId: string; revision: number }[] = [];
  const reads: Parameters<WorkingDocumentBridge['read']>[0][] = [];
  const state = {
    fail: undefined as ((input: Command, phase: 'before' | 'after') => void | Promise<void>) | undefined,
    turnPage: undefined as (() => void) | undefined,
    role: 'owner' as 'owner' | 'edit' | 'view',
    linked: true,
    team: false,
  };
  const collectionRows = (collection: Collection) => {
    if (!rows.has(collection)) rows.set(collection, new Map());
    return rows.get(collection)!;
  };
  const page = (collection: Collection, after = '') => {
    const sorted = [...collectionRows(collection).values()]
      .filter((record) => record.id > after)
      .sort((left, right) => left.id.localeCompare(right.id));
    return { items: structuredClone(sorted.slice(0, 2)), next: sorted.length > 2 ? sorted[1]!.id : null };
  };
  const control: WorkingDocumentBridge = {
    async read(query) {
      reads.push(query);
      if (query.revision !== undefined && query.revision !== revision)
        throw problem(409, 'DOCUMENT_CHANGED');
      const result = page(query.collection, query.after);
      const document = {
        id, title: 'Закупка', role: state.role, revision,
        ...(state.team && { workspace: { id: 'team', name: 'Отдел закупки' } }),
      };
      if (result.next) state.turnPage?.();
      return { document, records: result.items, next: result.next };
    },
    ...(addressable && { async changes(after: number) {
      return { revision, role: state.role, resync: false, changes: events.filter(event => event.revision > after),
        busyFields: [...leases.keys()].map(key => {
          const [collection, recordId] = JSON.parse(key) as [Collection, string];
          return { collection, recordId, field: 'payload' as const };
        }) };
    } }),
    async command(input) {
      commands.push(input);
      const receipt = receipts.get(input.commandId);
      if (receipt) return { ...receipt, replayed: true };
      await state.fail?.(input, 'before');
      const records = collectionRows(input.collection);
      const saved = records.get(input.recordId);
      if (input.kind === 'insert') {
        if (saved) throw problem(409, 'RECORD_EXISTS');
        revision++;
        records.set(input.recordId, {
          id: input.recordId, generation: crypto.randomUUID(), revision,
          values: input.values, fieldRevisions: { payload: revision },
        });
      } else {
        if (!saved || saved.generation !== input.generation)
          throw problem(409, 'RECORD_CHANGED');
        if (input.kind === 'delete') {
          if (leases.has(leaseKey(input.collection, input.recordId))) throw problem(409, 'FIELD_BUSY');
          if (saved.revision !== input.baseRevision) throw problem(409, 'RECORD_CHANGED');
          revision++;
          records.delete(input.recordId);
        } else {
          const field = input.fields[0]!;
          const key = leaseKey(input.collection, input.recordId);
          if (!field.leaseToken || leases.get(key) !== field.leaseToken) throw problem(409, 'LEASE_LOST');
          if (saved.fieldRevisions.payload !== field.baseRevision)
            throw problem(409, 'FIELD_REVISION_CHANGED');
          revision++;
          records.set(input.recordId, {
            ...saved, revision, values: { payload: field.value }, fieldRevisions: { payload: revision },
          });
          leases.delete(key);
        }
      }
      events.push({ kind: input.kind, collection: input.collection, recordId: input.recordId, revision });
      const outcome = { revision };
      receipts.set(input.commandId, outcome);
      await state.fail?.(input, 'after');
      return outcome;
    },
    async editField({ token }) {
      if (![...leases.values()].includes(token)) throw problem(409, 'LEASE_LOST');
    },
    async beginEdit({ collection, recordId, generation }) {
      if (state.role === 'view') throw problem(403, 'FORBIDDEN');
      const saved = collectionRows(collection).get(recordId);
      if (!saved || saved.generation !== generation) throw problem(409, 'RECORD_CHANGED');
      const key = leaseKey(collection, recordId);
      if (leases.has(key)) throw problem(409, 'FIELD_BUSY');
      const token = crypto.randomUUID();
      const record = structuredClone(saved);
      leases.set(key, token);
      addresses.set(token, collection);
      let pending: Command | undefined;
      async function send() {
        try {
          const receipt = await control.command(pending!);
          pending = undefined;
          return receipt;
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (status !== undefined && status < 500 && ![0, 408, 429].includes(status)) pending = undefined;
          throw error;
        }
      }
      return {
        record, token,
        get pending() { return Boolean(pending); },
        async save(value) {
          pending = {
            kind: 'update', commandId: crypto.randomUUID(), collection, recordId, generation,
            fields: [{ field: 'payload', value, baseRevision: record.fieldRevisions.payload ?? 0, leaseToken: token }],
          };
          return send();
        },
        retrySave: send,
        async cancel() {
          if (leases.get(key) === token) leases.delete(key);
        },
        finish() {},
      };
    },
    async source(_name, input = {}) {
      if (!state.linked) throw problem(404, 'DOCUMENT_SOURCE_UNAVAILABLE');
      if (input.after && (input.revision !== revision || input.sourceId !== 'supplier-source'))
        throw problem(409, 'DOCUMENT_CHANGED');
      const result = page('catalog', input.after);
      const atRevision = revision;
      if (result.next) state.turnPage?.();
      return {
        id: 'supplier-source', revision: atRevision, next: result.next,
        items: result.items.map(({ id, values }) => ({ recordId: id, values })),
      };
    },
    async openOrCreate() { throw Error('Not used for storage'); },
  };
  function seed(records: SeedRecord[]) {
    if (!records.length) return;
    revision++;
    for (const { collection, recordId, values } of records)
      collectionRows(collection).set(recordId, {
        id: recordId, generation: crypto.randomUUID(), revision, values,
        fieldRevisions: { payload: revision },
      });
  }
  function enableBatches() {
    control.prepareBatch = ({ updates = [], inserts = [], deletes = [], checks = [] }) => {
      const changes: Command[] = [];
      for (const {edit, value} of updates) changes.push({
        kind:'update', commandId:crypto.randomUUID(), collection:addresses.get(edit.token)!,
        recordId:edit.record.id, generation:edit.record.generation,
        fields:[{field:'payload',value,baseRevision:edit.record.revision,leaseToken:edit.token}],
      });
      for (const row of inserts) changes.push({...row,kind:'insert',commandId:crypto.randomUUID()});
      for (const row of deletes) changes.push({...row,kind:'delete',commandId:crypto.randomUUID()});
      async function save() {
        commands.push(...changes);
        for (const item of changes) await state.fail?.(item, 'before');
        for (const check of checks) {
          const row = collectionRows(check.collection).get(check.recordId);
          if (row?.generation !== check.generation || row.revision !== check.baseRevision)
            throw problem(409, 'DEPENDENCY_CHANGED');
        }
        for (const item of changes) {
          const row = collectionRows(item.collection).get(item.recordId);
          if (item.kind === 'insert') expect(row).toBeUndefined();
          else {
            if (item.kind === 'update' && leases.get(leaseKey(item.collection,item.recordId)) !== item.fields[0]!.leaseToken)
              throw problem(409, 'LEASE_LOST');
            expect(row?.generation).toBe(item.generation);
            expect(row?.revision).toBe(item.kind === 'update' ? item.fields[0]!.baseRevision : item.baseRevision);
          }
        }
        revision++;
        for (const item of changes) {
          const {collection,recordId,kind} = item;
          const rows = collectionRows(collection);
          if (kind === 'delete') rows.delete(recordId);
          else {
            rows.set(recordId, {id:recordId,generation:kind === 'insert' ? crypto.randomUUID() : item.generation,
              revision,fieldRevisions:{payload:revision},values:kind === 'insert' ? item.values : {payload:item.fields[0]!.value}});
            leases.delete(leaseKey(collection,recordId));
          }
          events.push({collection,recordId,kind,revision});
        }
        return {revision};
      }
      return {pending:false,save,retrySave:save};
    };
  }
  return { api: control, commands, reads, state, seed, enableBatches, collectionRows, change: () => { revision++; },
    expire(collection: Collection, recordId: string) { leases.delete(leaseKey(collection, recordId)); } };
}

const report = {
  fileName: 'Волмакс · остатки 🧮.xlsx',
  rows: Array.from({ length: 7000 }, (_, i) => ({ sku: 'Ё-' + i, available: i + 1 })),
  enabled: true,
};

describe('Orders Auto working document payloads', () => {
  it('updates an existing header with the AppBox field lease', async () => {
    const doc = memoryDocument();
    doc.seed(await seedPayload('work', { amount: 15 }));
    doc.state.fail = (command, phase) => {
      if (phase === 'before' && command.kind === 'update' &&
          !('leaseToken' in command.fields[0]!))
        throw problem(409, 'LEASE_LOST');
    };
    const previous = await readPayload(doc.api, 'work');
    await savePayload(doc.api, 'work', previous, { amount: 12 });
    expect((await readPayload(doc.api, 'work')).value).toEqual({ amount: 12 });
  });

  it('seeds and reads oversized Cyrillic reports through coherent pages', async () => {
    const doc = memoryDocument();
    const initial = await seedPayload('work', report);
    expect(initial.length).toBeGreaterThan(2);
    expect(initial.every((record) => record.values.payload.length <= 50000)).toBe(true);
    doc.seed(initial);
    doc.state.turnPage = () => {
      doc.state.turnPage = undefined;
      doc.change();
    };
    const read = await readPayload(doc.api, 'work');
    expect(read.value).toEqual(report);
    expect(read.document.revision).toBe(2);
  });

  it('reads the attached catalog at a single source revision', async () => {
    const doc = memoryDocument();
    doc.seed(await seedPayload('catalog', report));
    doc.state.turnPage = () => {
      doc.state.turnPage = undefined;
      doc.change();
    };
    await expect(readSourcePayload(doc.api, 'supplier_catalog')).resolves.toEqual({
      id: 'supplier-source', revision: 2, value: report,
    });
  });

  it('stages only changes, ignores a partial generation, and reclaims superseded chunks', async () => {
    const doc = memoryDocument();
    doc.seed(await seedPayload('work', report));
    const previous = await readPayload(doc.api, 'work');
    let currentAtPublish: unknown;
    doc.state.fail = async (command, phase) => {
      if (command.kind === 'update' && command.recordId === payloadHeaderId && phase === 'before')
        currentAtPublish = await readPayload(doc.api, 'work');
    };
    const committedRevision = await savePayload(doc.api, 'work', previous, { ...report, enabled: false });
    expect(currentAtPublish).toMatchObject({ value: report });
    expect(doc.commands.map((command) => command.kind)).toEqual(['insert', 'update', 'delete']);
    const current = await readPayload(doc.api, 'work');
    expect(current.value).toEqual({ ...report, enabled: false });
    expect(current.records.find(({ id }) => id === payloadHeaderId)?.fieldRevisions.payload).toBe(committedRevision);
    expect(current.document.revision).toBeGreaterThan(committedRevision);
    expect(doc.collectionRows('work').size).toBe(previous.records.length);
  });

  it('retries cleanup of superseded chunks after a transient AppBox failure', async () => {
    const doc = memoryDocument();
    doc.seed(await seedPayload('work', { amount: 15 }));
    const previous = await readPayload(doc.api, 'work');
    const retired = previous.records.find(row => row.id !== payloadHeaderId)!;
    doc.state.fail = (command, phase) => {
      if (command.kind === 'delete' && phase === 'before') throw problem(503, 'SERVICE_UNAVAILABLE');
    };
    await savePayload(doc.api, 'work', previous, { amount: 12 });
    expect(doc.collectionRows('work').has(retired.id)).toBe(true);

    doc.state.fail = undefined;
    const latest = await readUpdatedPayload(doc.api, 'work', previous);
    expect(latest.records.some(row => row.id === retired.id)).toBe(false);
    await savePayload(doc.api, 'work', latest, { amount: 18 });
    expect(doc.collectionRows('work').has(retired.id)).toBe(false);
    expect((await readPayload(doc.api, 'work')).value).toEqual({ amount: 18 });
  });

  it('safely rejects competing updates without damaging the winning generation', async () => {
    const doc = memoryDocument();
    doc.seed(await seedPayload('work', report));
    const previous = await readPayload(doc.api, 'work');
    const winner = { ...report, fileName: 'Принятый отчёт.xlsx' };
    await savePayload(doc.api, 'work', previous, winner);

    await expect(savePayload(doc.api, 'work', previous, { ...report, enabled: false }))
      .rejects.toMatchObject({ code: 'FIELD_REVISION_CHANGED' });

    expect(await readPayload(doc.api, 'work')).toMatchObject({ value: winner });
    expect(doc.collectionRows('work').size).toBe(previous.records.length);
  });

  it('retries a lost write receipt with its original id and content', async () => {
    const doc = memoryDocument();
    const first = await readPayload(doc.api, 'invoices');
    doc.state.fail = (_command, phase) => {
      if (phase === 'after') throw new Error('Тайм-аут записи');
    };
    await savePayload(doc.api, 'invoices', first, ['Счёт № 2']);
    expect(doc.commands).toHaveLength(4);
    expect(doc.commands[1]).toEqual(doc.commands[0]);
    expect(doc.commands[3]).toEqual(doc.commands[2]);
    expect(await readPayload(doc.api, 'invoices')).toMatchObject({ value: ['Счёт № 2'] });
  });

  it('checks the same publish command after both automatic attempts and the read leave its outcome unknown', async () => {
    const doc = memoryDocument();
    const initial = await readPayload(doc.api, 'work');
    const saves = createAutosaveLifecycle();
    let parked!: () => void;
    const waiting = new Promise<void>((resolve) => { parked = resolve; });
    saves.subscribe(() => { if (saves.needsCheck()) parked(); });
    let attempts = 0;
    doc.state.fail = (command, phase) => {
      if (command.recordId === payloadHeaderId && phase === 'before' && ++attempts <= 2)
        throw new Error('Ответ не получен');
    };
    const operation = saves.run(() => savePayload(doc.api, 'work', initial, ['Заказ'], saves.awaitReceipt));
    await waiting;
    expect((await readPayload(doc.api, 'work')).value).toBeNull();
    await expect(saves.check()).resolves.toMatchObject({ status: 'confirmed' });
    await expect(operation).resolves.toEqual(expect.any(Number));
    const commands = doc.commands.filter(({ recordId }) => recordId === payloadHeaderId);
    expect(commands).toHaveLength(3);
    expect(commands.every((item) => JSON.stringify(item) === JSON.stringify(commands[0]))).toBe(true);
    expect(await readPayload(doc.api, 'work')).toMatchObject({ value: ['Заказ'] });
  });

  it('does not publish a half-written report when AppBox rejects one staged block', async () => {
    const doc = memoryDocument();
    const previous = await readPayload(doc.api, 'work');
    let blocks = 0;
    doc.state.fail = (command, phase) => {
      if (command.kind === 'insert' && phase === 'before' && ++blocks === 2)
        throw problem(413, 'PAYLOAD_TOO_LARGE');
    };
    await expect(savePayload(doc.api, 'work', previous, report)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(doc.collectionRows('work').size).toBe(0);
    expect(await readPayload(doc.api, 'work')).toMatchObject({ value: null });
  });

  it('rejects a corrupt generation rather than returning empty business data', async () => {
    const doc = memoryDocument();
    const records = await seedPayload('catalog', report);
    doc.seed(records.filter(({ recordId }, index) => index !== 1 || recordId === payloadHeaderId));
    await expect(readSourcePayload(doc.api, 'supplier_catalog')).rejects.toThrow(/повреждены/i);
  });

  it('does not send any operation for a read-only document', async () => {
    const doc = memoryDocument();
    doc.state.role = 'view';
    const previous = await readPayload(doc.api, 'work');
    await expect(savePayload(doc.api, 'work', previous, report)).rejects.toThrow(/просмотр/i);
    expect(doc.commands).toEqual([]);
  });
});

const catalog: SharedSupplierCatalog = {
  kind: 'volmax-supplier-catalog',
  schemaVersion: 1,
  suppliers: ['Поставщик А', 'Поставщик Б'],
  products: [
    { code: '001', article: null, name: 'Первый товар' },
    { code: '002', article: null, name: 'Второй товар' },
  ],
  assignments: [],
};

async function catalogDocument(value = catalog) {
  const doc = memoryDocument();
  doc.state.linked = false;
  doc.seed(await seedPayload('catalog', value));
  return doc;
}

describe('AppBox supplier catalog editing', () => {
  it('creates an editable catalog in AppBox without a JSON file', async () => {
    const doc = memoryDocument();
    doc.state.linked = false;
    const orders = new OrdersDocument(doc.api);
    const before = await orders.loadSession();
    expect(before.catalog).toBeNull();
    const created = await orders.changeCatalog({ kind: 'create' }, before);
    expect(created.catalog.products).toEqual([]);
    expect(await readPayload(doc.api, 'catalog')).toMatchObject({
      value: { kind: 'volmax-supplier-catalog', products: [], assignments: [] },
    });
  });

  it('publishes supplier additions and merges independent assignment edits from two editors', async () => {
    const doc = await catalogDocument();
    const a = new OrdersDocument(doc.api);
    const b = new OrdersDocument(doc.api);
    const beforeA = await a.loadSession();
    const beforeB = await b.loadSession();
    await Promise.all([
      a.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' } }, beforeA),
      b.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['002'], supplier: 'Поставщик Б' } }, beforeB),
    ]);
    await a.changeCatalog({ kind: 'add-supplier', name: 'Новый поставщик' }, await a.loadSession());
    doc.state.linked = true;
    expect((await readSourcePayload<SharedSupplierCatalog>(doc.api, 'supplier_catalog')).value).toMatchObject({
      suppliers: ['Поставщик А', 'Поставщик Б', 'Новый поставщик'],
      assignments: expect.arrayContaining([
        { skuCode: '001', primary: 'Поставщик А', additional: [] },
        { skuCode: '002', primary: 'Поставщик Б', additional: [] },
      ]),
    });
  });

  it('keeps the first competing change on the same SKU and rejects a stale full backup restore', async () => {
    const doc = await catalogDocument();
    const a = new OrdersDocument(doc.api);
    const b = new OrdersDocument(doc.api);
    const beforeA = await a.loadSession();
    const beforeB = await b.loadSession();
    await a.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' } }, beforeA);
    expect(await b.hasUpdate()).toBe(true);
    await expect(b.changeCatalog({
      kind: 'assign', command: { kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик Б' },
    }, beforeB)).rejects.toThrow(/связи.*изменились/i);
    await expect(b.changeCatalog({ kind: 'restore', backup: catalog }, beforeB)).rejects.toThrow(/справочник.*изменился/i);
    expect((await readPayload<SharedSupplierCatalog>(doc.api, 'catalog')).value?.assignments).toEqual([
      { skuCode: '001', primary: 'Поставщик А', additional: [] },
    ]);
  });

  it('edits the catalog card by exact 1C code, preserves unrelated links and restores a backup', async () => {
    const doc = await catalogDocument({
      ...catalog,
      assignments: [{ skuCode: '001', primary: 'Поставщик А', additional: [] }],
    });
    const orders = new OrdersDocument(doc.api);
    const before = await orders.loadSession();
    const product = { code: '001', name: 'Новое наименование', article: 'ART-1', unit: 'упак' };
    await expect(orders.changeCatalog({ kind: 'save-product', product, isNew: true }, before))
      .rejects.toThrow(/уже есть/i);
    const saved = await orders.changeCatalog({ kind: 'save-product', product, isNew: false }, before);
    expect((await readPayload<SharedSupplierCatalog>(doc.api, 'catalog')).value).toMatchObject({
      products: [product, catalog.products[1]],
      assignments: before.catalog!.assignments,
    });
    await orders.changeCatalog({ kind: 'restore', backup: catalog }, saved);
    expect((await readPayload<SharedSupplierCatalog>(doc.api, 'catalog')).value).toEqual(catalog);
  });

  it('prevents writes from a linked workspace and a viewer of the source', async () => {
    const doc = await catalogDocument();
    const orders = new OrdersDocument(doc.api);
    const command = { kind: 'add-supplier', name: 'Новый поставщик' } as const;
    doc.state.role = 'view';
    await expect(orders.changeCatalog(command, await orders.loadSession())).rejects.toThrow(/просмотр/i);
    doc.state.role = 'edit';
    doc.state.team = true;
    doc.state.linked = true;
    await expect(orders.changeCatalog(command, await orders.loadSession())).rejects.toThrow(/исходном документе/i);
    expect(doc.commands).toEqual([]);
  });
});

function historyRecord(sourceId: string, at: string): InvoiceHistoryRecord {
  const orderId = 'order';
  return {
    id: historyOrderKey(sourceId, [orderId]),
    sourceId, basis: 'current', orderIds: [orderId],
    revisions: [{
      kind: 'closed', at, supplier: { name: 'Поставщик', inn: '7801000101' }, documents: [],
      orders: [{ id: orderId, branch: 'Регион', exportedAt: null, positions: [{
        key: 'row', skuCode: 'SKU', article: 'A', name: 'Товар', unit: 'шт',
        requested: 2, invoiced: 0, outcome: 'full', reason: 'closed', stockStatus: 'BELOW_MIN', refusalAt: at,
      }] }],
    }],
  };
}

test('publishes the invoice and consumes the work lease without changing the business revision', async () => {
  const doc = memoryDocument('doc', true);
  doc.enableBatches();
  doc.state.linked = false;
  const work = workspaceFromState(createInitialState({ workspaceId: 'doc', workspaceRevision: 7 }));
  doc.seed(await seedPayload('work', { workspace: work, files: [], catalog: null, catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const peer = new OrdersDocument(doc.api);
  await buyer.loadSession();
  await peer.loadSession();
  const record = historyRecord('doc', '2026-12-03T08:42:00.000Z');
  let checkedLock = false;
  doc.state.fail = async ({ collection }, phase) => {
    if (collection !== 'invoices' || phase !== 'before' || checkedLock) return;
    checkedLock = true;
    const locked = (await peer.load()).workspace!;
    expect(locked.data.rebalance.transferPosting).toBeUndefined();
    await expect(peer.save({ ...locked, revision: locked.revision + 1 }, locked.revision, []))
      .rejects.toMatchObject({code: 'FIELD_BUSY'});
  };
  await buyer.changeInvoiceHistory(() => ({ records: [record], result: undefined }), { workspaceId: 'doc', revision: 7 });
  expect(checkedLock).toBe(true);
  expect(await peer.loadInvoiceHistory()).toEqual([record]);
  const unlocked = (await peer.load()).workspace!;
  expect(unlocked.revision).toBe(7);
  expect(doc.collectionRows('work').get(payloadHeaderId)?.revision)
    .toBe(doc.collectionRows('invoices').get(payloadHeaderId)?.revision);
  expect(unlocked.data.rebalance.transferPosting).toBeUndefined();
  await peer.save({ ...unlocked, revision: 8 }, 7, []);
});

test('collects the team history through paginated session reads and prefers the original over a reimported copy', async () => {
  const first = memoryDocument();
  const second = memoryDocument('second');
  const third = memoryDocument('third');
  first.state.team = true;
  const original = historyRecord('second', '2026-11-25T09:00:00.000Z');
  const unrelated = historyRecord('third', '2026-11-26T09:00:00.000Z');
  const stale = historyRecord('second', '2026-11-19T09:00:00.000Z');
  first.seed(await seedPayload('invoices', [stale]));
  second.seed(await seedPayload('invoices', [original]));
  third.seed(await seedPayload('invoices', [unrelated]));
  const reads: string[] = [];
  const bridge = {
    ...first.api,
    async listSessions(page: { after?: string } = {}) {
      const id = page.after ? 'third' : 'second';
      return { items: [{ id, title: id, updatedAt: 1 }], next: page.after ? null : 'second' };
    },
    async openSession(input: { documentId: string }) { return input; },
    async readSession({ documentId, ...query }: Parameters<WorkingDocumentBridge['read']>[0] & { documentId: string }) {
      reads.push(documentId + ':' + query.collection);
      return (documentId === 'second' ? second.api : third.api).read(query);
    },
  };
  const result = await new OrdersDocument(bridge).loadInvoiceHistoryOverview();
  expect(result.records).toEqual([original, unrelated]);
  expect(result.workspace).toMatchObject({ name: 'Отдел закупки', currentDocumentId: 'doc' });
  expect(result.workspace?.sessions).toEqual(new Map([['second', 'second'], ['third', 'third']]));
  expect(reads).toEqual(expect.arrayContaining(['second:invoices', 'third:invoices']));
  expect(reads.every((entry) => entry.endsWith(':invoices'))).toBe(true);
  expect(await new OrdersDocument(first.api).loadInvoiceHistory()).toEqual([stale]);
});

test('reads and edits one workspace catalog from different report documents using the base role', async () => {
  const north = memoryDocument();
  const south = memoryDocument();
  const primary = memoryDocument();
  const peer = memoryDocument();
  primary.state.team = peer.state.team = true;
  const connect = (doc: typeof primary, base: typeof primary) => new OrdersDocument({
    ...doc.api,
    async read(query) {
      const result = await doc.api.read(query);
      return { ...result, document: { ...result.document, workspaceBase: 'session' as const } };
    },
    base: { ...base.api },
  });
  const author = connect(primary, north);
  const colleague = connect(peer, north);
  const otherSpace = connect(peer, south);
  expect((await author.loadSession()).catalog).toBeNull();
  await author.changeCatalog({ kind: 'create' }, await author.loadSession());
  await author.changeCatalog({ kind: 'add-supplier', name: 'Общий поставщик' }, await author.loadSession());
  expect((await colleague.loadSession()).catalog?.suppliers).toContain('Общий поставщик');
  expect((await otherSpace.loadSession()).catalog).toBeNull();
  expect(primary.commands).toHaveLength(0);
  expect(peer.commands).toHaveLength(0);
  north.state.role = 'view';
  expect(await colleague.hasUpdate()).toBe(true);
  const view = await colleague.loadSession();
  expect(view.catalogReadOnly).toBe(true);
  await expect(colleague.changeCatalog({ kind: 'add-supplier', name: 'Запрещённый' }, view))
    .rejects.toThrow(/просмотр/);
  expect((await readPayload<SharedSupplierCatalog>(north.api, 'catalog')).value?.suppliers).not.toContain('Запрещённый');
});

test('finds an existing legacy report past a damaged archive and uses a content key for new reports', async () => {
  const base = memoryDocument('base');
  const legacy = memoryDocument('legacy');
  const damaged = memoryDocument('damaged');
  damaged.seed([{ collection: 'work', recordId: payloadHeaderId, values: { payload: 'повреждённый архив' } }]);
  base.state.team = true;
  const minMax = {
    skus: [{ code: '001', article: 'A', name: 'Товар', referencePrice: 1, reportedTotalStock: 0 }],
    branchStocks: [{ skuCode: '001', branch: 'Склад', stock: 0, min: 1, max: 3 }],
    branches: ['Склад'],
  };
  const workspace = (report: typeof minMax, title: string) => workspaceFromState(createInitialState({
    minMax: report, minMaxFileName: title,
  }));
  const legacyReport = { ...minMax, branchStocks: [{ ...minMax.branchStocks[0]!, branch: 'СКЛАД' }] };
  legacy.seed(await seedPayload('work', {
    workspace: workspace(legacyReport, 'Прежний файл.xlsx'), files: [], catalog: null, catalogSource: null,
  }));
  const opened: string[] = [];
  const created: string[] = [];
  const bridge: WorkingDocumentBridge = {
    ...base.api,
    base: base.api,
    async read(query) {
      const result = await base.api.read(query);
      return { ...result, document: { ...result.document, workspaceBase: 'root' } };
    },
    async listSessions() {
      return { items: [
        { id: 'damaged', title: 'Повреждённый архив', updatedAt: 2 },
        { id: 'legacy', title: 'Прежний сеанс', updatedAt: 1 },
      ], next: null };
    },
    async readSession({ documentId, ...query }) {
      return (documentId === 'damaged' ? damaged.api : legacy.api).read(query);
    },
    async openSession({ documentId }) {
      opened.push(documentId);
      return { documentId };
    },
    async openOrCreate(input) {
      created.push(input.intakeKey);
      return { document: { id: 'new', title: input.title, revision: 0, role: 'edit' }, replayed: false };
    },
  };
  const app = new OrdersDocument(bridge);
  await app.loadSession();
  expect(await app.openReport(workspace(minMax, 'Новое имя.xlsx'), [])).toBe('legacy');
  expect(opened).toEqual(['legacy']);
  expect(created).toHaveLength(0);
  const changed = { ...minMax, branchStocks: [{ ...minMax.branchStocks[0]!, stock: 2 }] };
  expect(await app.openReport(workspace(changed, 'Новое имя.xlsx'), [])).toBe('new');
  await app.openReport(workspace(changed, 'Копия.xlsx'), []);
  expect(created).toHaveLength(2);
  expect(created[1]).toBe(created[0]);
});

it('keeps saved supplier assignments intact when the linked catalog is unavailable', async () => {
  const doc = memoryDocument('doc', true);
  doc.state.linked = false;
  const bridge = new OrdersDocument(doc.api);
  const state = rebalanceAppState();
  const stored = workspaceFromState({ ...state, workspaceId: 'doc', workspaceRevision: 1 });
  doc.seed(await seedPayload('work', { workspace: stored, files: [], catalog: null, catalogSource: 'old-source' }));

  const session = await bridge.loadSession();
  expect(session.sourceUnavailable).toBe(true);
  expect(session.workspace?.data.supplierAssignments).toBeUndefined();
  expect((await bridge.load()).workspace?.data.supplierAssignments).toEqual(stored.data.supplierAssignments);
});

it('reserves transfer posting without folding addressed quantities or changing their phase', async () => {
  const doc = memoryDocument('doc', true);
  doc.enableBatches();
  doc.state.linked = false;
  const bridge = new OrdersDocument(doc.api);
  const state = rebalanceAppState();
  state.workspaceId = 'doc';
  state.workspaceRevision = 1;
  state.rebalance.proposal = createProposal(state);
  const line = state.rebalance.proposal.transfers[0]!;
  const old = workspaceFromState(state);
  doc.seed(await seedPayload('work', { workspace: old, files: [], catalog: null, catalogSource: null }));
  const edit = await bridge.beginQuantity({ kind: 'transfer', runId: state.rebalance.proposal.runId,
    sourceLineId: line.sourceLineId }, () => {});
  await edit.save(line.qty - 1);

  const opened = (await bridge.load()).workspace!;
  const locked = { ...opened, revision: 2, data: { ...opened.data, rebalance: {
    ...opened.data.rebalance, transferPosting: { token: 'posting', expiresAt: Date.now() + 120_000 },
  } } };
  await bridge.save(locked, 1, [], undefined, 'transfer-posting');
  const saved = await bridge.load();
  expect(saved.workspace?.data.rebalance.proposal?.transfers[0]?.qty).toBe(line.qty - 1);
  expect(saved.workspace?.data.rebalance.transferPosting?.token).toBe('posting');
  expect(saved.value?.workspace?.schemaVersion === 1 && saved.value.workspace.data.rebalance.proposal?.transfers[0]?.qty)
    .toBe(line.qty);
  expect(saved.value?.cellPhase).toBeUndefined();

  const prepared = prepareAcceptedChange(stateFromWorkspace(saved.workspace!), {
    kind: 'accept', expectedRevision: 0, ids: [line.sourceLineId],
  }).patch.rebalance!;
  await bridge.save({ ...locked, revision: 3, data: { ...locked.data,
    rebalance: { ...prepared, transferPosting: undefined },
  } }, 2, []);
  const final = (await bridge.load()).workspace!;
  expect(final.data.rebalance.accepted[0]?.qty).toBe(line.qty - 1);
  expect(final.data.rebalance.transferPosting).toBeUndefined();
});

it('saves the transfer selection while a colleague holds a quantity cell', async () => {
  const doc = memoryDocument('doc', true);
  doc.enableBatches();
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceId = 'doc';
  state.workspaceRevision = 1;
  state.rebalance.proposal = createProposal(state);
  const proposal = state.rebalance.proposal;
  const line = proposal.transfers[0]!;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: null, catalogSource: null }));
  const writer = new OrdersDocument(doc.api);
  const colleague = new OrdersDocument(doc.api);
  await Promise.all([writer.loadSession(), colleague.loadSession()]);
  const edit = await colleague.beginQuantity({ kind: 'transfer', runId: proposal.runId, sourceLineId: line.sourceLineId }, () => {});
  expect(doc.commands.filter(command => command.kind === 'insert')).toHaveLength(1);
  const opened = (await writer.load()).workspace!;
  await writer.save({ ...opened, revision: 2, data: { ...opened.data, rebalance: {
    ...opened.data.rebalance, selectedLineIds: [line.sourceLineId],
  } } }, 1, [], undefined, 'transfer-selection');
  await edit.save(line.qty - 1);
  const saved = await writer.load();
  expect(saved.value?.cellPhase).toBeUndefined();
  expect(saved.workspace?.data.rebalance.selectedLineIds).toEqual([line.sourceLineId]);
  expect(saved.workspace?.data.rebalance.proposal?.transfers[0]?.qty).toBe(line.qty - 1);
});

it('refreshes only the addressed records changed since the previous read', async () => {
  const doc = memoryDocument('doc', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceId = 'doc';
  state.workspaceRevision = 1;
  state.edits = [];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: null, catalogSource: null }));
  for (let index = 0; index < 12; index++) {
    const marker = await beginQuantityEdit(doc.api, { kind: 'order', branch: 'Получатель', skuCode: 'MARKER-' + index }, () => {});
    await marker.cancel();
  }
  const reader = new OrdersDocument(doc.api);
  const writer = new OrdersDocument(doc.api);
  await Promise.all([writer.loadSession(), reader.loadSession()]);
  const edit = await writer.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  await edit.save(18);
  doc.reads.length = 0;
  expect((await reader.load()).workspace?.data.edits[0]?.qty).toBe(18);
  expect(doc.reads).toHaveLength(2);
  expect(doc.reads[1]).toMatchObject({ collection: 'work', limit: 1 });
});

it('reuses recent cell records after publishing a workspace with their values folded into it', async () => {
  const doc = memoryDocument('doc', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceId = 'doc';
  state.workspaceRevision = 1;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: null, catalogSource: null }));
  const bridge = new OrdersDocument(doc.api);
  await bridge.loadSession();
  const address = { kind: 'order', branch: 'Получатель', skuCode: 'SKU1' } as const;
  const marker = await bridge.beginQuantity(address, () => {});
  await marker.cancel();
  const minimum = await bridge.beginQuantity({ kind: 'order-minimum' }, () => {});
  await minimum.save(5000);

  const opened = (await bridge.load()).workspace!;
  await bridge.save({ ...opened, revision: 2 }, 1, []);
  doc.commands.length = 0;
  const edit = await bridge.beginQuantity(address, () => {});
  expect(doc.commands.filter(command => command.kind === 'insert')).toHaveLength(0);
  await edit.save(18);
  const saved = (await bridge.load()).workspace!;
  expect(saved.data.edits.find(row => row.skuCode === 'SKU1')?.qty).toBe(18);
  expect(saved.data.settings.minimumOrderAmount).toBe(5000);
});

it('publishes the ledger and the lock atomically in a workspace readable after rollback', async () => {
  const doc = memoryDocument();
  doc.state.linked = false;
  const bridge = new OrdersDocument(doc.api);
  const old = workspaceFromState(createInitialState({ workspaceId: 'doc', workspaceRevision: 99 }));
  doc.seed(await seedPayload('work', { workspace: old, files: [], catalog: null, catalogSource: null }));
  expect((await bridge.loadSession()).workspace?.revision).toBe(99);
  const locked = {
    ...old,
    revision: 100,
    data: { ...old.data, rebalance: {
      ...old.data.rebalance,
      selectedLineIds: ['line'],
      transferPosting: { token: 'posting', expiresAt: Date.now() + 120_000 },
    } },
  };
  await bridge.save(locked, 99, []);
  const header = () => JSON.parse(doc.collectionRows('work').get(payloadHeaderId)!.values.payload) as {
    sections: [string, string[]][];
  };
  const relativeIds = new Map(header().sections);
  // A rollback opens the literal workspace field with the released schema-1 reader.
  expect((await readPayload<{ workspace: typeof old }>(doc.api, 'work')).value?.workspace)
    .toMatchObject({ schemaVersion: 1, revision: 100, data: { rebalance: { acceptedRevision: 0 } } });
  expect((await bridge.load()).workspace?.data.rebalance.transferPosting?.token).toBe('posting');
  doc.commands.length = 0;
  doc.reads.length = 0;
  const finished = {
    ...locked,
    revision: 101,
    data: { ...locked.data, rebalance: {
      ...locked.data.rebalance,
      acceptedRevision: 1,
      postedAt: '2026-12-03T08:42:00.000Z',
      ordersApplied: { revision: 0, transfers: [] },
      selectedLineIds: [],
      transferPosting: undefined,
    } },
  };
  await bridge.save(finished, 100, []);
  expect(doc.reads.filter(({ collection }) => collection === 'work')).toMatchObject([
    { limit: 1 },
  ]);
  doc.reads.length = 0;
  expect((await bridge.load()).workspace?.revision).toBe(101);
  expect(doc.reads.filter(({ collection }) => collection === 'work').length).toBeLessThanOrEqual(4);
  expect(doc.reads.every(({ limit }) => limit === 1)).toBe(true);
  const newIds = new Map(header().sections);
  expect(newIds.get('files')).toEqual(relativeIds.get('files'));
  expect(doc.commands.some(({ recordId }) => relativeIds.get('files')?.includes(recordId))).toBe(false);
  expect((await new OrdersDocument(doc.api).load()).workspace).toMatchObject({
    revision: 101, data: { rebalance: { acceptedRevision: 1, ordersApplied: { revision: 0 } } },
  });
});

it('retains the unchanged report blocks when an edit shifts both ends of a legacy workspace', async () => {
  const doc = memoryDocument();
  doc.state.linked = false;
  const old = workspaceFromState(createInitialState({ workspaceId: 'doc', workspaceRevision: 99 }));
  old.data.minMax = { branches: [], branchStocks: [], skus: Array.from({ length: 4200 }, (_, i) => ({
    code: String(i), name: 'Товар ' + crypto.randomUUID(), article: 'A' + i,
    referencePrice: 100, reportedTotalStock: null,
  })) };
  const sample = createProposal(rebalanceAppState());
  old.data.rebalance.proposal = { ...sample, transfers: Array.from({ length: 2400 }, (_, i) => ({
    ...sample.transfers[0]!, sourceLineId: String(i), skuCode: String(i),
  })) };
  const initially = await seedPayload('work', { workspace: old, files: [], catalog: null, catalogSource: null });
  doc.seed(initially);
  const bridge = new OrdersDocument(doc.api);
  await bridge.loadSession();
  const next = { ...old, revision: 100, data: { ...old.data, rebalance: { ...old.data.rebalance,
    transferPosting: { token: 'lock', expiresAt: Date.now() + 120_000 },
  } } };
  await bridge.save(next, 99, []);
  const retired = doc.commands.filter(c => c.kind === 'delete');
  expect(retired.length).toBeLessThan(5);
  const legacy = (await readPayload<{ workspace: typeof old }>(doc.api, 'work')).value!.workspace;
  expect(legacy.schemaVersion).toBe(1);
  expect(legacy.data.minMax).toEqual(old.data.minMax);
  expect(legacy.data.rebalance.proposal).toEqual(old.data.rebalance.proposal);
});

it('keeps pending decisions in Boost and exposes consistent manual quantities and approvals on rollback', async () => {
  const doc = memoryDocument();
  doc.state.linked = false;
  const initial = rebalanceAppState();
  initial.workspaceId = 'doc';
  initial.workspaceRevision = 1;
  initial.rebalance.proposal = createProposal(initial);
  initial.edits = [{ skuCode: 'SKU1', branch: 'Получатель', qty: 44 }];
  initial.reviewedOrderIds = derive(initial).projection.orders.map(order => order.id);
  initial.exportedOrderIds = [...initial.reviewedOrderIds];
  const old = workspaceFromState(initial);
  doc.seed(await seedPayload('work', { workspace: old, files: [], catalog: null, catalogSource: null }));
  const bridge = new OrdersDocument(doc.api);
  await bridge.loadSession();
  const { patch } = prepareAcceptedChange(initial, { kind: 'accept', expectedRevision: 0,
    ids: [initial.rebalance.proposal.transfers[0]!.sourceLineId] });
  await bridge.save(workspaceFromState({ ...initial, ...patch, workspaceRevision: 2 }), 1, []);
  const current = (await bridge.load()).workspace!;
  expect(current.data.edits).toEqual(initial.edits);
  expect(current.data.reviewedOrderIds).toEqual(initial.reviewedOrderIds);
  const oldBuild = await readPayload<{ workspace: typeof old }>(doc.api, 'work');
  const rollback = oldBuild.value!.workspace;
  expect(rollback.data.rebalance.accepted).toHaveLength(1);
  expect(rollback.data.rebalance.ordersApplied).toBeUndefined();
  expect(rollback.data.edits).toEqual([]);
  expect(rollback.data.reviewedOrderIds).toEqual([]);
  expect(rollback.data.exportedOrderIds).toEqual([]);
  expect(derive(stateFromWorkspace(rollback)).projection.orders[0]?.totalQty).toBe(35);
  await savePayload(doc.api, 'work', oldBuild, { workspace: { ...rollback, revision: 3 },
    files: [], catalog: null, catalogSource: null });
  const upgraded = (await bridge.load()).workspace!;
  expect(upgraded.revision).toBe(3);
  expect(upgraded.data.rebalance.ordersApplied).toBeUndefined();
  expect(upgraded.data.edits).toEqual([]);
});

it('opens the intermediate split format and converts it on the next save', async () => {
  const doc = memoryDocument();
  doc.state.linked = false;
  const old = workspaceFromState(createInitialState({ workspaceId: 'doc', workspaceRevision: 2 }));
  const { revision, updatedAt, data, ...rest } = old;
  const { rebalance, ...report } = data;
  const { selectedLineIds, rejectedLineIds, accepted, acceptedRevision, ...transferPlan } = rebalance;
  doc.seed(await seedPayload('work', { workspace: { ...rest, schemaVersion: 2, data: report },
    transferPlan, transferSelection: { selectedLineIds, rejectedLineIds },
    postedTransfers: { accepted, acceptedRevision }, workRevision: { revision, updatedAt },
    files: [], catalog: null, catalogSource: null }));
  const bridge = new OrdersDocument(doc.api);
  const opened = (await bridge.loadSession()).workspace!;
  expect(opened.data.rebalance.acceptedRevision).toBe(0);
  await bridge.save({ ...opened, revision: 3 }, 2, []);
  expect((await readPayload<{ workspace: typeof old }>(doc.api, 'work')).value?.workspace)
    .toMatchObject({ schemaVersion: 1, revision: 3, data: { rebalance: { acceptedRevision: 0 } } });
});

it('resumes interrupted realignment below the document quota and leaves room for a released writer', async () => {
  const doc = memoryDocument();
  const old = { workspace: { revision: 99, report: randomBytes(6 * 1024 * 1024).toString('base64') },
    files: randomBytes(7 * 1024 * 1024).toString('base64') };
  doc.seed(await seedPayload('work', old));
  const next = { ...old, workspace: { ...old.workspace, revision: 100 } };
  let swaps = 0;
  doc.state.fail = (cmd, phase) => {
    if (phase === 'before' && cmd.recordId === payloadHeaderId && ++swaps === 2)
      throw problem(403, 'WRITE_INTERRUPTED');
  };
  await expect(savePayload(doc.api, 'work', await readPayload(doc.api, 'work'), next))
    .rejects.toThrow('WRITE_INTERRUPTED');
  const interrupted = await readPayload<typeof old>(doc.api, 'work');
  expect(interrupted.value?.workspace).toEqual(old.workspace);
  doc.state.fail = undefined;
  await savePayload(doc.api, 'work', interrupted, next);
  const reopened = await readPayload<typeof old>(doc.api, 'work');
  expect(reopened.value).toEqual(next);
  // seedPayload uses the same fixed grid as the old writer. A subsequent
  // revision of the same width must only need a header and one new data block.
  const stored = new Set(reopened.records.map(row => row.values.payload));
  const rollback = await seedPayload('work', { ...next, workspace: { ...next.workspace, revision: 101 } });
  expect(rollback.filter(row => !stored.has(row.values.payload))).toHaveLength(2);
}, 30_000);

it('restores the applied ledger in order when one posted movement was revoked', async () => {
  const doc = memoryDocument();
  doc.state.linked = false;
  const s = rebalanceAppState();
  s.workspaceId = 'doc';
  s.workspaceRevision = 1;
  s.rebalance.proposal = createProposal(s);
  Object.assign(s, prepareAcceptedChange(s, { kind: 'accept', expectedRevision: 0,
    ids: s.rebalance.proposal.transfers.map(row => row.sourceLineId) }).patch);
  const applied = s.rebalance.accepted;
  s.rebalance.ordersApplied = { revision: s.rebalance.acceptedRevision };
  const old = workspaceFromState(s);
  doc.seed(await seedPayload('work', { workspace: old, files: [], catalog: null, catalogSource: null }));
  const bridge = new OrdersDocument(doc.api);
  await bridge.loadSession();
  const { patch } = prepareAcceptedChange(s, { kind: 'revoke', expectedRevision: 1, ids: [applied[0]!.transferId] });
  await bridge.save(workspaceFromState({ ...s, ...patch, workspaceRevision: 2 }), 1, []);
  const raw = await readPayload<{ transferWorkflow: { appliedRows: unknown[] } }>(doc.api, 'work');
  expect(raw.value!.transferWorkflow.appliedRows).toEqual([applied[0], 0]);
  const reopened = (await bridge.load()).workspace!.data.rebalance;
  expect(reopened.ordersApplied!.transfers).toEqual(applied);
  expect(reopened.accepted).toEqual([applied[1]]);
});


test('merges legacy branch spellings in shared orders and resets an aliased quantity after reopening', async () => {
  const doc = memoryDocument('legacy-min-max', true);
  doc.state.linked = false;
  const supplier = 'ИП Баранов Роман Борисович';
  const state = createInitialState({
    workspaceRevision: 1,
    minMax: {
      skus: [
        { code: 'SKU1', article: 'A', name: 'Товар 1', referencePrice: 100, reportedTotalStock: 0 },
        { code: 'SKU2', article: 'B', name: 'Товар 2', referencePrice: 100, reportedTotalStock: 0 },
      ],
      branches: ['Ленина'],
      branchStocks: [
        { skuCode: 'SKU1', branch: 'Ленина', stock: 0, min: 1, max: 5 },
        { skuCode: 'SKU2', branch: 'ЛЕНИНА', stock: 0, min: 1, max: 10 },
      ],
    },
    edits: [{ branch: 'ЛЕНИНА', skuCode: 'SKU2', qty: 12 }],
    exportedOrderIds: [`Ленина\0${supplier}`, `ЛЕНИНА\0${supplier}`],
    supplierAssignments: ['SKU1', 'SKU2'].map(skuCode => ({ skuCode, primary: supplier, additional: [] })),
  });
  const workspace = workspaceFromState(state);
  doc.seed(await seedPayload('work', { workspace, files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const first = new OrdersDocument(doc.api);

  let saved = (await first.loadSession()).workspace!;
  expect(derive(stateFromWorkspace(saved)).projection.orders.map(({ branch, totalAmount }) =>
    [branch, totalAmount])).toEqual([['Ленина', 1700]]);
  const alias = { kind: 'order', branch: 'ЛЕНИНА', skuCode: 'SKU2' } as const;
  const aliasEdit = await beginQuantityEdit(doc.api, alias, () => {});
  await aliasEdit.save(quantityPayload(alias, legacyCellPhase, { qty: 13, orderId: `ЛЕНИНА\0${supplier}` }));
  const edit = await first.beginQuantity({ kind: 'order', branch: 'Ленина', skuCode: 'SKU2' }, () => {});
  expect(edit.value).toBe(13);
  await edit.save(10);

  // AppBox copies preserve record contents but can assign new revisions in another order.
  const copied = memoryDocument('copied-legacy-min-max', true);
  copied.state.linked = false;
  const records = [...doc.collectionRows('work').values()].map(({ id: recordId, values }) =>
    ({ collection: 'work' as const, recordId, values }));
  copied.seed(records.filter(({ recordId }) => recordId !== aliasEdit.record.id));
  copied.seed(records.filter(({ recordId }) => recordId === aliasEdit.record.id));
  const reopened = new OrdersDocument(copied.api);
  saved = (await reopened.loadSession()).workspace!;
  expect(saved.revision).toBe(workspace.revision);
  expect(derive(stateFromWorkspace(saved)).projection.orders.map(({ branch, totalAmount, lines }) =>
    [branch, totalAmount, lines.map(({ skuCode, orderQty }) => [skuCode, orderQty])]))
    .toEqual([['Ленина', 1500, [['SKU1', 5], ['SKU2', 10]]]]);
  expect(selectArchivedInvoiceOrders(stateFromWorkspace(saved), null).map(({ branch, archivedBasis, totalQty }) =>
    [branch, archivedBasis, totalQty])).toEqual([['Ленина', 'session', 5], ['ЛЕНИНА', 'session', 12]]);
});

test('quantity leases keep drafts separate and preserve independent confirmed values when the snapshot advances', async () => {
  const doc = memoryDocument('shared-doc', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  const catalog = createSupplierCatalog(state);
  const address: QuantityAddress = { kind: 'order', branch: 'Получатель', skuCode: 'SKU1' };
  state.edits = [{ branch: address.branch, skuCode: address.skuCode, qty: 15 }];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog, catalogSource: null }));
  const first = new OrdersDocument(doc.api);
  const second = new OrdersDocument(doc.api);
  await Promise.all([first.loadSession(), second.loadSession()]);
  const edit = await first.beginQuantity(address, () => {});
  expect(edit.value).toBe(15);
  await expect(second.beginQuantity(address, () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });
  expect((await second.load()).workspace?.data.edits[0]?.qty).toBe(15);
  const work = (await second.load()).workspace!;
  await expect(second.save({ ...work, revision: 2, data: { ...work.data, reviewedOrderIds: ['some-order'] } }, 1, []))
    .rejects.toThrow('Завершите правку количества');
  let dropped = true;
  doc.state.fail = (input, phase) => {
    if (dropped && phase === 'after' && input.kind === 'update' && input.recordId !== payloadHeaderId) {
      dropped = false;
      throw problem(500, 'TIMEOUT');
    }
  };
  await edit.save(12);
  expect(dropped).toBe(false);
  const writes = doc.commands.filter(command => command.kind === 'update' && command.recordId !== payloadHeaderId);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  const saved = (await second.loadSession()).workspace!;
  expect(saved.data.edits.find(row => row.skuCode === 'SKU1')?.qty).toBe(12);
  expect(saved.revision).toBe(1);
  await second.save({ ...saved, revision: 2, data: { ...saved.data, reviewedOrderIds: ['current-review'] } }, 1, []);
  const folded = (await first.loadSession()).workspace!;
  expect(folded.data.edits[0]?.qty).toBe(12);
  expect(folded.data.reviewedOrderIds).toEqual(['current-review']);
  const again = await second.beginQuantity(address, () => {});
  expect(again.value).toBe(12);
  await again.cancel();
  const afterCancel = await first.beginQuantity(address, () => {});
  expect(afterCancel.value).toBe(12);
  await afterCancel.cancel();
});


test('supplier assignment leases are shared by sessions of one space and isolated from another space', async () => {
  const base = memoryDocument('space-base', true);
  const otherBase = memoryDocument('other-space-base', true);
  const state = rebalanceAppState();
  const catalog = createSupplierCatalog(state)!;
  const records = await seedPayload('catalog', sharedCatalogFromLocal(catalog));
  base.seed(records);
  otherBase.seed(records);
  function session(id: string, store: typeof base) {
    const source = memoryDocument(id, true);
    source.state.team = true;
    return new OrdersDocument({ ...source.api, base: store.api, async read(query) {
      const page = await source.api.read(query);
      return { ...page, document: { ...page.document, workspaceBase: 'session' } };
    } });
  }
  const a = session('a', base), b = session('b', base), c = session('c', otherBase);
  await Promise.all([a.loadSession(), b.loadSession(), c.loadSession()]);
  const first = await a.beginCatalogAssignment('SKU1', () => {});
  await expect(b.beginCatalogAssignment('SKU1', () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });
  const independent = await c.beginCatalogAssignment('SKU1', () => {});
  await independent.cancel();
  const supplier = catalog.suppliers!.find(name => name !== catalog.assignments[0]?.primary)!;
  await first.save({ kind: 'set-primary', skuCodes: ['SKU1'], supplier });
  const fresh = await b.beginCatalogAssignment('SKU1', () => {});
  expect(fresh.assignment?.primary).toBe(supplier);
  await fresh.cancel();
  expect((await b.loadSession()).catalog?.assignments[0]?.primary).toBe(supplier);
  expect((await c.loadSession()).catalog?.assignments[0]?.primary).toBe(catalog.assignments[0]?.primary);
  base.state.role = 'view';
  await expect(b.beginCatalogAssignment('SKU1', () => {})).rejects.toThrow('только для просмотра');
});

test('a bulk supplier assignment preserves an open individual edit on a different SKU', async () => {
  const doc = memoryDocument('shared-catalog', true);
  doc.state.linked = false;
  doc.seed(await seedPayload('catalog', {
    ...catalog, products: [...catalog.products, { code: '003', name: 'Третий товар', article: null }],
  }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  const [, beforeBulk] = await Promise.all([a.loadSession(), b.loadSession()]);
  const edit = await a.beginCatalogAssignment('001', () => {});
  const assign = (skuCodes: string[]) => b.changeCatalog({
    kind: 'assign', command: { kind: 'set-primary', skuCodes, supplier: 'Поставщик Б' },
  }, beforeBulk);

  try {
    await expect(assign(['001', '002'])).rejects.toThrow('Завершите правку связей товара');
    expect((await b.loadSession()).catalog?.assignments).toEqual([]);

    await assign(['002', '003']);
    expect((await b.loadSession()).catalog?.assignments).toEqual([
      { skuCode: '002', primary: 'Поставщик Б', additional: [] },
      { skuCode: '003', primary: 'Поставщик Б', additional: [] },
    ]);
    await expect(b.beginCatalogAssignment('001', () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });

    await edit.save({ kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' });
    expect((await b.loadSession()).catalog?.assignments).toEqual(expect.arrayContaining([
      { skuCode: '001', primary: 'Поставщик А', additional: [] },
      { skuCode: '002', primary: 'Поставщик Б', additional: [] },
      { skuCode: '003', primary: 'Поставщик Б', additional: [] },
    ]));
  } finally {
    await edit.cancel();
  }
});

test.each(['before', 'after'] as const)('a confirmed supplier edit survives when it reaches AppBox %s the disjoint bulk header update', async (timing) => {
  const doc = memoryDocument('shared-catalog', true);
  doc.state.linked = false;
  doc.seed(await seedPayload('catalog', catalog));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  const [, beforeBulk] = await Promise.all([a.loadSession(), b.loadSession()]);
  const edit = await a.beginCatalogAssignment('001', () => {});
  let release!: () => void;
  let staged!: () => void;
  const ready = new Promise<void>(resolve => { staged = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase !== 'before' || input.kind !== 'update' || input.collection !== 'catalog') return;
    if (input.recordId !== payloadHeaderId) {
      staged();
      await gate;
    } else if (timing === 'before') {
      release();
      await saving;
    }
  };
  const saving = edit.save({ kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' });
  const expected = [
    { skuCode: '001', primary: 'Поставщик А', additional: [] },
    { skuCode: '002', primary: 'Поставщик Б', additional: [] },
  ];
  try {
    await ready;
    // The SKU lease remains valid, and the client has yet to receive the header lease loss notification.
    doc.expire('catalog', payloadHeaderId);
    const saved = await b.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['002'], supplier: 'Поставщик Б' } }, beforeBulk);
    if (timing === 'before') expect(saved.catalog.assignments.slice().sort((a, b) => a.skuCode.localeCompare(b.skuCode))).toEqual(expected);
  } finally {
    release();
    await saving;
    await edit.cancel();
  }
  const reloaded = await new OrdersDocument(doc.api).loadSession();
  expect(reloaded.catalog?.assignments.slice().sort((a, b) => a.skuCode.localeCompare(b.skuCode))).toEqual(expected);
});

test('a native catalog remains editable when concurrent assignments exceed the portable JSON limit', async () => {
  const doc = memoryDocument('shared-catalog', true);
  doc.state.linked = false;
  const filler = { code: '003', article: null, name: '' };
  const padded = { ...catalog, products: [...catalog.products, filler] };
  const startingBytes = new TextEncoder().encode(JSON.stringify(padded)).byteLength;
  filler.name = 'x'.repeat(APPBOX_JSON_LIMIT - startingBytes - 90);
  const assigned = [
    { skuCode: '001', primary: 'Поставщик А', additional: [] },
    { skuCode: '002', primary: 'Поставщик Б', additional: [] },
  ];
  for (const assignment of assigned)
    expect(() => parseSharedCatalog({ ...padded, assignments: [assignment] })).not.toThrow();
  expect(() => parseSharedCatalog({ ...padded, assignments: assigned })).toThrow('Справочник больше 2 МиБ');

  doc.seed(await seedPayload('catalog', padded));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  const [, beforeBulk] = await Promise.all([a.loadSession(), b.loadSession()]);
  const edit = await a.beginCatalogAssignment('001', () => {});
  let release!: () => void;
  let staged!: () => void;
  const ready = new Promise<void>(resolve => { staged = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.collection === 'catalog' && input.recordId !== payloadHeaderId) {
      staged();
      await gate;
    }
  };
  const saving = edit.save({ kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' });
  try {
    await ready;
    doc.expire('catalog', payloadHeaderId);
    await b.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['002'], supplier: 'Поставщик Б' } }, beforeBulk);
  } finally {
    release();
    await saving;
    await edit.cancel();
  }

  const reloaded = new OrdersDocument(doc.api);
  const current = await reloaded.loadSession();
  expect(current.catalog?.assignments.slice().sort((a, b) => a.skuCode.localeCompare(b.skuCode))).toEqual(assigned);
  const next = await reloaded.beginCatalogAssignment('002', () => {});
  await next.save({ kind: 'add-additional', skuCode: '002', supplier: 'Поставщик А' });
  const afterEdit = await reloaded.loadSession();
  expect(afterEdit.catalog?.assignments.find(({ skuCode }) => skuCode === '002')?.additional).toEqual(['Поставщик А']);
  const saved = await reloaded.changeCatalog({ kind: 'add-supplier', name: 'Поставщик В' }, afterEdit);
  expect(saved.catalog.suppliers).toContain('Поставщик В');
});

test('a native catalog copy preserves a late supplier edit and ignores a superseded record', async () => {
  const doc = memoryDocument('shared-catalog', true);
  doc.state.linked = false;
  doc.seed(await seedPayload('catalog', {
    ...catalog, products: [...catalog.products, { code: '003', name: 'Третий товар', article: null }],
  }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  await Promise.all([a.loadSession(), b.loadSession()]);
  const prior = await a.beginCatalogAssignment('002', () => {});
  await prior.save({ kind: 'set-primary', skuCodes: ['002'], supplier: 'Поставщик А' });
  const beforeBulk = await b.loadSession();
  const edit = await a.beginCatalogAssignment('001', () => {});
  let release!: () => void;
  let staged!: () => void;
  const ready = new Promise<void>(resolve => { staged = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase !== 'before' || input.collection !== 'catalog') return;
    if (input.kind === 'delete' && doc.collectionRows('catalog').get(input.recordId)?.values.payload.includes('"skuCode":"002"'))
      throw problem(403, 'FORBIDDEN');
    if (input.kind === 'update' && input.recordId !== payloadHeaderId) {
      staged();
      await gate;
    }
  };
  const saving = edit.save({ kind: 'set-primary', skuCodes: ['001'], supplier: 'Поставщик А' });
  try {
    await ready;
    doc.expire('catalog', payloadHeaderId);
    await b.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['002'], supplier: null } }, beforeBulk);
    await b.changeCatalog({ kind: 'assign', command: { kind: 'set-primary', skuCodes: ['003'], supplier: 'Поставщик Б' } }, await b.loadSession());
  } finally {
    release();
    await saving;
    await edit.cancel();
  }

  // AppBox exports record IDs and payloads, then assigns fresh field revisions on import.
  const copy = memoryDocument('copied-catalog', true);
  copy.state.linked = false;
  copy.seed(Array.from(doc.collectionRows('catalog').values(), ({ id, values }) => ({ collection: 'catalog', recordId: id, values })));
  const copied = new OrdersDocument(copy.api);
  expect((await copied.loadSession()).catalog?.assignments.slice().sort((a, b) => a.skuCode.localeCompare(b.skuCode))).toEqual([
    { skuCode: '001', primary: 'Поставщик А', additional: [] },
    { skuCode: '003', primary: 'Поставщик Б', additional: [] },
  ]);

  const reopened = await copied.beginCatalogAssignment('002', () => {});
  await reopened.save({ kind: 'set-primary', skuCodes: ['002'], supplier: 'Поставщик А' });
  expect((await copied.loadSession()).catalog?.assignments.find(({ skuCode }) => skuCode === '002')?.primary).toBe('Поставщик А');
});

test('an individual supplier edit cannot open on a SKU while its bulk assignment publishes', async () => {
  const doc = memoryDocument('shared-catalog', true);
  doc.state.linked = false;
  doc.seed(await seedPayload('catalog', catalog));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  const [before] = await Promise.all([a.loadSession(), b.loadSession()]);
  let release!: () => void;
  let staged!: () => void;
  const ready = new Promise<void>(resolve => { staged = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.recordId === payloadHeaderId) {
      staged();
      await gate;
    }
  };
  const publishing = a.changeCatalog({
    kind: 'assign', command: { kind: 'set-primary', skuCodes: ['001', '002'], supplier: 'Поставщик Б' },
  }, before);

  try {
    await ready;
    await expect(b.beginCatalogAssignment('001', () => {})).rejects.toMatchObject({ code: 'CATALOG_PUBLISHING' });
  } finally {
    release();
    await publishing;
  }
  const edit = await b.beginCatalogAssignment('001', () => {});
  try {
    expect(edit.assignment?.primary).toBe('Поставщик Б');
  } finally {
    await edit.cancel();
  }
});

test('retains the confirmed invoice blocks when a lost reply outlives the source reservation', async () => {
  const doc = memoryDocument();
  doc.seed(await seedPayload('invoices', [{ invoice: 'earlier' }]));
  const previous = await readPayload(doc.api, 'invoices');
  const next = [{ invoice: 'confirmed' }];
  let dropped = true;
  doc.state.fail = (input, phase) => {
    if (dropped && phase === 'after' && input.kind === 'update' && input.recordId === payloadHeaderId) {
      dropped = false;
      throw problem(500, 'TIMEOUT');
    }
  };
  await savePayload(doc.api, 'invoices', previous, next, undefined, async () => {
    if (!dropped) throw new Error('The source reservation expired');
  });
  expect(dropped).toBe(false);
  expect((await readPayload(doc.api, 'invoices')).value).toEqual(next);
});

test('saves another order quantity while the first is waiting for its AppBox receipt', async () => {
  const doc = memoryDocument('audit-doc', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  const secondSku = { ...state.minMax!.skus[0]!, code: 'SKU2' };
  state.minMax!.skus.push(secondSku);
  state.minMax!.branchStocks.push(...state.minMax!.branchStocks.map(row => ({ ...row, skuCode: 'SKU2' })));
  state.suppliers!.history.push({ ...state.suppliers!.history[0]!, skuCode: 'SKU2' });
  state.supplierAssignments = [...state.supplierAssignments!, { ...state.supplierAssignments![0]!, skuCode: 'SKU2' }];
  const catalog = createSupplierCatalog(state);
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog, catalogSource: null }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  await Promise.all([a.loadSession(), b.loadSession()]);
  const first = await a.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  const second = await b.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU2' }, () => {});
  let dropped = 0;
  doc.state.fail = (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.recordId !== payloadHeaderId && dropped < 2) {
      dropped++;
      throw problem(503, 'NETWORK_UNKNOWN');
    }
  };
  const waiting = new Promise<void>(resolve => {
    const stop = a.saves.subscribe(() => { if (a.saves.needsCheck()) { stop(); resolve(); } });
  });
  const saving = first.save(12);
  try {
    await waiting;
    await expect(second.save(18)).resolves.toBe(18);
    expect(a.saves.needsCheck()).toBe(true);
  } finally {
    await a.saves.check();
    await saving;
  }
  const stored = (await a.load()).workspace!;
  expect(stored.data.edits.map(edit => edit.qty).sort()).toEqual([12, 18]);
});


test('opens an order cell only after publication of the session snapshot has finished', async () => {
  const doc = memoryDocument('snapshot', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  const address: QuantityAddress = { kind: 'order', branch: 'Получатель', skuCode: 'SKU1' };
  state.edits = [{ branch: 'Получатель', skuCode: 'SKU1', qty: 15 }];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const publisher = new OrdersDocument(doc.api);
  const colleague = new OrdersDocument(doc.api);
  const [opened] = await Promise.all([publisher.loadSession(), colleague.loadSession()]);
  let release!: () => void;
  let staged!: () => void;
  const ready = new Promise<void>(resolve => { staged = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.recordId === payloadHeaderId) {
      staged();
      await gate;
    }
  };
  const workspace = opened.workspace!;
  const publishing = publisher.save({ ...workspace, revision: 2, data: { ...workspace.data,
    edits: [{ branch: 'Получатель', skuCode: 'SKU1', qty: 20 }] } }, 1, []);
  try {
    await ready;
    await expect(colleague.beginQuantity(address, () => {})).rejects.toMatchObject({ code: 'SESSION_PUBLISHING' });
    const events = await doc.api.changes!(0);
    expect(events.busyFields.map(field => field.recordId)).toEqual([payloadHeaderId]);
  } finally {
    release();
    await publishing;
  }
  const edit = await colleague.beginQuantity(address, () => {});
  expect(edit.value).toBe(20);
  await expect(edit.save(12)).resolves.toBe(12);
  expect((await publisher.load()).workspace?.data.edits[0]?.qty).toBe(12);
});

test('opens independent fields for three employees while one refresh read is delayed', async () => {
  const doc = memoryDocument('three-editors', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  const addresses = [
    { kind: 'order', branch: 'Получатель', skuCode: 'SKU1' },
    { kind: 'order-minimum' },
    { kind: 'transfer-minimum' },
  ] as const;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  for (const address of addresses) await (await beginQuantityEdit(doc.api, address, () => {})).cancel();
  let release!: () => void;
  let reachedRead!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { reachedRead = resolve; });
  let delayFirstRead = false;
  const editor = new OrdersDocument({ ...doc.api, async read(query) {
    if (delayFirstRead) {
      delayFirstRead = false;
      reachedRead();
      await gate;
    }
    return doc.api.read(query);
  } });
  const colleagues = [new OrdersDocument(doc.api), new OrdersDocument(doc.api)] as const;
  await Promise.all([editor, ...colleagues].map(client => client.loadSession()));
  delayFirstRead = true;
  const opening = editor.beginQuantity(addresses[0], () => {});
  const opened = new Array<Awaited<typeof opening>>();
  try {
    await reading;
    // The slow read belongs to one field and must leave the publication
    // header available to both colleagues, while that field remains leased.
    opened.push(await colleagues[0].beginQuantity(addresses[1], () => {}));
    opened.push(await colleagues[1].beginQuantity(addresses[2], () => {}));
    await expect(colleagues[1].beginQuantity(addresses[0], () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });
  } finally {
    release();
    opened.unshift(await opening);
  }
  try {
    await Promise.all([opened[0]!.save(12), opened[1]!.save(1400), opened[2]!.save(900)]);
    const saved = (await editor.load()).workspace!.data;
    expect(saved.edits).toEqual([{ branch: 'Получатель', skuCode: 'SKU1', qty: 12 }]);
    expect(saved.settings.minimumOrderAmount).toBe(1400);
    expect(saved.rebalance.config.transferAmountFilter?.threshold).toBe(900);
  } finally {
    await Promise.all(opened.map(edit => edit.cancel()));
  }
});

test('persists shared minimums independently and invalidates affected order reviews', async () => {
  const doc = memoryDocument('shared-thresholds', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.settings = { ...state.settings, minimumOrderAmount: 0 };
  const orderId = derive(state).projection.orders[0]!.id;
  state.reviewedOrderIds = [orderId];
  state.exportedOrderIds = [orderId];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  await Promise.all([a.loadSession(), b.loadSession()]);
  const orderThreshold: QuantityAddress = { kind: 'order-minimum' };
  const transferThreshold: QuantityAddress = { kind: 'transfer-minimum' };
  const orderEdit = await a.beginQuantity(orderThreshold, () => {});
  expect(orderEdit.value).toBe(0);
  await expect(b.beginQuantity(orderThreshold, () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });
  const transferEdit = await b.beginQuantity(transferThreshold, () => {});
  await Promise.all([orderEdit.save(99_999), transferEdit.save(12_345)]);
  let snapshot = (await b.load()).workspace!;
  expect(snapshot.data.settings.minimumOrderAmount).toBe(99_999);
  expect(snapshot.data.rebalance.config.transferAmountFilter?.threshold).toBe(12_345);
  expect(snapshot.data.reviewedOrderIds).toEqual([]);
  expect(snapshot.data.exportedOrderIds).toEqual([]);
  const undo = await a.beginQuantity(orderThreshold, () => {});
  await undo.save(0);
  snapshot = (await b.load()).workspace!;
  expect(snapshot.data.settings.minimumOrderAmount).toBe(0);
  expect(snapshot.data.reviewedOrderIds).toEqual([]);
  expect(snapshot.data.exportedOrderIds).toEqual([]);
  await b.save({ ...snapshot, revision: 2, data: { ...snapshot.data,
    settings: { ...snapshot.data.settings, thresholdMode: 'BRANCH_SUPPLIER' } } }, 1, []);
  const folded = (await a.load()).workspace!;
  expect(folded.data.settings).toEqual({ minimumOrderAmount: 0, thresholdMode: 'BRANCH_SUPPLIER' });
  expect(folded.data.rebalance.config.transferAmountFilter?.threshold).toBe(12_345);
});

async function stockEditingScenario() {
  const doc = memoryDocument('donor-stock', true);
  doc.enableBatches();
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.minMax!.branches.push('Другой получатель');
  state.minMax!.branchStocks.push({ skuCode: 'SKU1', branch: 'Другой получатель', stock: 10, min: 20, max: 60 });
  state.rebalance.registry.push({ id: 'b3', name: 'Другой получатель', aliases: [], active: true });
  const proposal = createProposal(state);
  const route = proposal.transfers[0]!;
  state.rebalance.proposal = { ...proposal, transfers: [
    { ...route, fromBranchId: 'b1', toBranchId: 'b2', sourceLineId: 'first', qty: 10 },
    { ...route, fromBranchId: 'b1', toBranchId: 'b3', sourceLineId: 'second', qty: 10 },
  ] };
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  await Promise.all([a.loadSession(), b.loadSession()]);
  const first = await a.beginQuantity({ kind: 'transfer', runId: proposal.runId, sourceLineId: 'first' }, () => {});
  const second = await b.beginQuantity({ kind: 'transfer', runId: proposal.runId, sourceLineId: 'second' }, () => {});
  return { doc, a, b, first, second };
}

test('serializes competing transfer saves only for the same donor and SKU', async () => {
  const { doc, a, first, second } = await stockEditingScenario();
  let notify!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { notify = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update') {
      notify();
      await gate;
    }
  };
  const saving = first.save(60);
  try {
    await arrived;
    await expect(second.save(60)).rejects.toThrow('с тем же запасом');
  } finally {
    release();
    await saving;
  }
  await expect(second.save(60)).rejects.toMatchObject({ code: 'TRANSFER_STOCK_RESERVED' });
  await expect(second.save(35)).resolves.toBe(35);
  const transfers = (await a.load()).workspace?.data.rebalance.proposal?.transfers;
  expect(transfers?.map(row => row.qty)).toEqual([60, 35]);
});

test('rejects a late quantity command after the donor lease expires and a colleague saves', async () => {
  const { doc, a, first, second } = await stockEditingScenario();
  let donorRecordId: string | undefined;
  let notify!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { notify = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase !== 'before' || input.kind !== 'update' || donorRecordId) return;
    donorRecordId = [...doc.collectionRows('work').values()].find(row =>
      row.values.payload.includes('"kind":"transfer-stock"'))!.id;
    notify();
    await gate;
  };
  const delayed = first.save(60);
  try {
    await arrived;
    doc.expire('work', donorRecordId!);
    await expect(second.save(60)).resolves.toBe(60);
  } finally {
    release();
  }
  await expect(delayed).rejects.toMatchObject({ code: 'LEASE_LOST' });
  const quantities = (await a.load()).workspace?.data.rebalance.proposal?.transfers.map(row => row.qty);
  expect(quantities).toEqual([10, 60]);
});

test('rejects the late transfer save if the row lease expired even when the stock token remains valid', async () => {
  const { doc, a, b, first, second } = await stockEditingScenario();
  await second.cancel();
  const proposal = (await a.load()).workspace!.data.rebalance.proposal!;
  const row = [...doc.collectionRows('work').values()].find(item =>
    item.values.payload.includes('"sourceLineId":"first"'))!;
  let notify!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { notify = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update') {
      notify();
      await gate;
    }
  };
  const saving = first.save(30);
  let replacement;
  try {
    await arrived;
    doc.expire('work', row.id);
    replacement = await b.beginQuantity({ kind: 'transfer', runId: proposal.runId, sourceLineId: 'first' }, () => {});
    expect(replacement.value).toBe(10);
  } finally {
    release();
    await expect(saving).rejects.toMatchObject({ code: 'LEASE_LOST' });
  }
  expect((await a.load()).workspace?.data.rebalance.proposal?.transfers[0]?.qty).toBe(10);
  await replacement.save(20);
  expect((await a.load()).workspace?.data.rebalance.proposal?.transfers[0]?.qty).toBe(20);
});

test('removes sibling order reviews when two independent saves jointly cross the supplier minimum', async () => {
  const doc = memoryDocument('supplier-minimum', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.minMax!.skus[0]!.referencePrice = 10;
  state.minMax!.branches = ['А', 'Б'];
  state.rebalance.registry = ['А', 'Б'].map((name, i) => ({ id: `branch-${i}`, name, active: true, aliases: [] }));
  state.minMax!.branchStocks = ['А', 'Б'].map(branch => ({ skuCode: 'SKU1', branch, stock: 0, min: 5, max: 6 }));
  state.suppliers!.history[0]!.weightedUnitCost = 10;
  state.settings = { minimumOrderAmount: 50, thresholdMode: 'SUPPLIER_TOTAL' };
  const orders = derive(state).projection.orders;
  expect(orders.map(order => order.totalAmount)).toEqual([60, 60]);
  state.reviewedOrderIds = orders.map(order => order.id);
  state.exportedOrderIds = orders.map(order => order.id);
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const a = new OrdersDocument(doc.api);
  const b = new OrdersDocument(doc.api);
  await Promise.all([a.loadSession(), b.loadSession()]);
  const qty = await a.beginQuantity({ kind: 'order', branch: 'А', skuCode: 'SKU1' }, () => {});
  const minimum = await b.beginQuantity({ kind: 'order-minimum' }, () => {});
  let notify!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { notify = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.recordId.startsWith('00000000-0001-8')) {
      notify();
      await gate;
    }
  };
  const saving = qty.save(2);
  try {
    await arrived;
    await expect(minimum.save(100)).resolves.toBe(100);
  } finally {
    release();
    await saving;
  }
  let saved = (await a.load()).workspace!;
  expect(saved.data.reviewedOrderIds).toEqual([]);
  expect(saved.data.exportedOrderIds).toEqual([]);
  const undo = await b.beginQuantity({ kind: 'order-minimum' }, () => {});
  await undo.save(50);
  saved = (await a.load()).workspace!;
  expect(saved.data.reviewedOrderIds).toEqual([]);
  expect(saved.data.exportedOrderIds).toEqual([]);
});

test('saves individual transfer conditions while order quantities and the transfer minimum are open', async () => {
  const doc = memoryDocument('independent-conditions', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.edits = [{ branch: 'Получатель', skuCode: 'SKU1', qty: 15 }];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const first = new OrdersDocument(doc.api);
  const second = new OrdersDocument(doc.api);
  await Promise.all([first.loadSession(), second.loadSession()]);
  const order = await first.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  const minimum = await first.beginQuantity({ kind: 'transfer-minimum' }, () => {});
  await Promise.all([
    second.changeTransferCondition({ field: 'recipientTrigger', value: 'BELOW_MAX' }),
    second.changeTransferCondition({ field: 'receiverPct', value: 75 }),
    second.changeTransferCondition({ field: 'transferMinimumEnabled', value: true }),
    second.changeTransferCondition({ field: 'stockExceptionEnabled', value: true }),
    second.changeTransferCondition({ field: 'stockExceptionMultiplier', value: 3 }),
  ]);
  await order.save(12);
  await minimum.save(4500);
  const current = (await second.load()).workspace!;
  expect(current.revision).toBe(1);
  expect(current.data.edits).toEqual([{ branch: 'Получатель', skuCode: 'SKU1', qty: 12 }]);
  expect(current.data.rebalance.config).toMatchObject({
    recipientTrigger: 'BELOW_MAX', receiverPct: 75,
    transferAmountFilter: { enabled: true, threshold: 4500 },
    stockAmountException: { enabled: true, multiplier: 3 },
  });
  await second.save({ ...current, revision: 2, data: { ...current.data, settings: { ...current.data.settings, thresholdMode: 'BRANCH_SUPPLIER' } } }, 1, []);
  const folded = (await first.load()).workspace!;
  expect(folded.data.rebalance.config).toEqual(current.data.rebalance.config);
  expect(folded.data.edits).toEqual(current.data.edits);
});

test('keeps the latest local slider value when the first change is still saving', async () => {
  const doc = memoryDocument('queued-condition', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const editor = new OrdersDocument(doc.api);
  let release!: () => void;
  let started!: () => void;
  const staged = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  doc.state.fail = async (input, phase) => {
    if (phase === 'before' && input.kind === 'update' && input.fields[0]?.value.includes('"value":80')) {
      started();
      await gate;
    }
  };
  const first = editor.changeTransferCondition({ field: 'receiverPct', value: 80 });
  await staged;
  const second = editor.changeTransferCondition({ field: 'receiverPct', value: 65 });
  const saves = Promise.allSettled([first, second]);
  try {
    await editor.changeTransferCondition({ field: 'recipientTrigger', value: 'BELOW_MAX' });
    expect((await editor.load()).workspace?.data.rebalance.config.recipientTrigger).toBe('BELOW_MAX');
  } finally {
    release();
  }
  expect(await saves).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }]);
  expect((await editor.load()).workspace?.data.rebalance.config.receiverPct).toBe(65);
});

test('grants the receiver target exclusively before input and saves only the current field', async () => {
  const doc = memoryDocument('shared-receiver-target', true);
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const first = new OrdersDocument(doc.api);
  const second = new OrdersDocument(doc.api);
  await Promise.all([first.loadSession(), second.loadSession()]);
  const address: QuantityAddress = { kind: 'transfer-condition', field: 'receiverPct' };
  const edit = await first.beginQuantity(address, () => {});
  expect(edit.value).toBe(100);
  await expect(second.beginQuantity(address, () => {})).rejects.toMatchObject({ code: 'FIELD_BUSY' });
  await second.changeTransferCondition({ field: 'recipientTrigger', value: 'BELOW_MAX' });
  expect((await second.load()).workspace?.data.rebalance.config.receiverPct).toBe(100);
  await edit.save(75);
  const fresh = await second.beginQuantity(address, () => {});
  expect(fresh.value).toBe(75);
  await fresh.cancel();
  expect((await second.load()).workspace?.data.rebalance.config).toMatchObject({
    recipientTrigger: 'BELOW_MAX', receiverPct: 75,
  });
});

test('publishes small payloads in one SDK request and verifies the exact command after an unknown result', async () => {
  const doc = memoryDocument('batch', true);
  doc.seed(await seedPayload('work', { amount: 15 }));
  const previous = await readPayload(doc.api, 'work');
  let prepared = 0, attempts = 0;
  doc.api.prepareBatch = input => {
    prepared++;
    expect(input.updates?.[0]?.edit.record.id).toBe(payloadHeaderId);
    expect(input.inserts).toHaveLength(1);
    expect(input.deletes).toHaveLength(1);
    return {
      get pending() { return attempts < 3; },
      async save() { attempts++; throw problem(503, 'EDIT_OUTCOME_UNKNOWN'); },
      async retrySave() {
        if (++attempts < 3) throw problem(503, 'EDIT_OUTCOME_UNKNOWN');
        return {revision: 2, replayed:true};
      },
    };
  };
  const revision = await savePayload(doc.api, 'work', previous, {amount:12}, async retry => (await retry())!);
  expect([revision, prepared, attempts, doc.commands.length]).toEqual([2,1,3,0]);
});

test('rejects an order write if a new supplier assignment commits after the last catalog read', async () => {
  const doc = memoryDocument('doc', true);
  doc.enableBatches();
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceId = 'doc';
  state.workspaceRevision = 1;
  state.edits = [];
  const catalog = createSupplierCatalog(state)!;
  doc.seed(await seedPayload('catalog', sharedCatalogFromLocal(catalog)));
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: null, catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const peer = new OrdersDocument(doc.api);
  await Promise.all([buyer.loadSession(), peer.loadSession()]);
  const edit = await buyer.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  const assignment = await peer.beginCatalogAssignment('SKU1', () => {});
  const supplier = catalog.suppliers!.find(name => name !== assignment.assignment?.primary)!;
  doc.state.fail = async (item, phase) => {
    if (item.collection !== 'work' || phase !== 'before') return;
    doc.state.fail = undefined;
    await assignment.save({ kind: 'set-primary', skuCodes: ['SKU1'], supplier });
  };
  await expect(edit.save(18)).rejects.toMatchObject({ cause: { code: 'DEPENDENCY_CHANGED' } });
  const result = await buyer.loadSession();
  expect(result.workspace?.data.edits).toEqual([]);
  expect(result.catalog?.assignments.find(row => row.skuCode === 'SKU1')?.primary).toBe(supplier);
});

test('publishes the new order for reconciliation without interrupting an open transfer minimum', async () => {
  const doc = memoryDocument('export-session', true);
  doc.state.linked = false;
  doc.enableBatches();
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.edits = [{ branch: 'Получатель', skuCode: 'SKU1', qty: 15 }];
  const original = derive(state).projection.orders[0]!;
  state.exportedOrders = [original];
  state.exportedOrderIds = [original.id];
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const peer = new OrdersDocument(doc.api);
  await Promise.all([buyer.loadSession(), peer.loadSession()]);
  const address = { kind: 'order', branch: 'Получатель', skuCode: 'SKU1' } as const;
  await (await buyer.beginQuantity(address, () => {})).save(27);
  const minimum = await peer.beginQuantity({ kind: 'transfer-minimum' }, () => {});
  const current = (await buyer.load()).workspace!;
  const order = derive(stateFromWorkspace(current)).projection.orders[0]!;
  expect(order.lines[0]?.orderQty).toBe(27);
  const next = { ...current, revision: 2, data: { ...current.data, exportedOrders: [order], exportedOrderIds: [order.id] } };
  await buyer.save(next, 1, [], undefined, { orderExport: [order] });
  const readOrder = async () => {
    const saved = (await peer.load()).workspace!;
    expect(saved.data.exportedOrderIds).toEqual([order.id]);
    expect(selectArchivedInvoiceOrders(stateFromWorkspace(saved), peer.catalog)[0]?.lines[0]?.orderQty).toBe(27);
  };
  await readOrder();
  await minimum.save(7891);
  await readOrder();
  expect((await buyer.load()).workspace?.data.rebalance.config.transferAmountFilter?.threshold).toBe(7891);
});

test('rejects a target lease acquired between export preparation and publication', async () => {
  const doc = memoryDocument('export-race', true);
  doc.state.linked = false;
  doc.enableBatches();
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: createSupplierCatalog(state), catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const peer = new OrdersDocument(doc.api);
  const current = (await buyer.loadSession()).workspace!;
  await peer.loadSession();
  const order = derive(state).projection.orders[0]!;
  await buyer.checkOrderExport([order], (await buyer.load()).document.revision);
  const edit = await peer.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  const next = { ...current, revision: 2, data: { ...current.data, exportedOrders: [order], exportedOrderIds: [order.id] } };
  await expect(buyer.save(next, 1, [], undefined, { orderExport: [order] })).rejects.toThrow(/редактирует/);
  expect((await peer.load()).workspace?.data.exportedOrders ?? []).toHaveLength(0);
  await edit.cancel();
});

test('rejects a stale order edit even after the new catalog has already been activated', async () => {
  const doc = memoryDocument('reassigned', true);
  doc.enableBatches();
  doc.state.linked = false;
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  const catalog = createSupplierCatalog(state)!;
  doc.seed(await seedPayload('catalog', sharedCatalogFromLocal(catalog)));
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: null, catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const peer = new OrdersDocument(doc.api);
  await Promise.all([buyer.loadSession(), peer.loadSession()]);
  const orderId = derive(state).projection.orders[0]!.id;
  const address = { kind: 'order', branch: 'Получатель', skuCode: 'SKU1', orderId } as const;
  const edit = await buyer.beginQuantity(address, () => {});
  const assignment = await peer.beginCatalogAssignment('SKU1', () => {});
  const supplier = catalog.suppliers!.find(name => name !== assignment.assignment?.primary)!;
  await assignment.save({ kind: 'set-primary', skuCodes: ['SKU1'], supplier });
  await buyer.loadSession();
  await expect(edit.save(23)).rejects.toThrow('Поставщик изменился');
  await edit.cancel();
  await expect(buyer.beginQuantity(address, () => {})).rejects.toThrow('Поставщик изменился');
  expect((await peer.load()).workspace?.data.edits).toEqual([]);
  const next = await buyer.beginQuantity({ ...address, orderId: 'Получатель\0' + supplier }, () => {});
  expect(next.value).not.toBe(23);
  await next.cancel();
});

async function transferCalculationFixture() {
  const doc = memoryDocument('transfer-calculation', true);
  doc.state.linked = false;
  doc.enableBatches();
  const state = rebalanceAppState();
  state.workspaceRevision = 1;
  state.edits = [{ branch: 'Получатель', skuCode: 'SKU1', qty: 15 }];
  state.catalog = createSupplierCatalog(state);
  doc.seed(await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog: state.catalog, catalogSource: null }));
  const buyer = new OrdersDocument(doc.api);
  const planner = new OrdersDocument(doc.api);
  await Promise.all([buyer.loadSession(), planner.loadSession()]);
  const initial = stateFromWorkspace((await planner.load()).workspace!);
  initial.catalog = planner.catalog;
  const session = createWorkspaceSession({ initial, publish() {},
    save: (work, revision, files, options) => planner.save(work, revision, files ?? [], undefined, options?.sharedMetadata) });
  const calculate = () => session.commit(current => ({ rebalance: {
    ...current.rebalance, proposal: createProposal(current), selectedLineIds: [], rejectedLineIds: [], tab: 'results',
  } }));
  return { doc, buyer, planner, calculate };
}

test('a transfer calculation preserves an open order, including its later save', async () => {
  const { buyer, planner, calculate } = await transferCalculationFixture();
  const edit = await buyer.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  expect(edit.value).toBe(15);
  await calculate();
  const proposal = (await buyer.load()).workspace!.data.rebalance.proposal!;
  expect(proposal.transfers.length).toBeGreaterThan(0);
  await edit.save(23);
  const result = (await planner.load()).workspace!.data;
  expect(result.edits[0]?.qty).toBe(23);
  expect(result.rebalance.proposal?.runId).toBe(proposal.runId);
});

test('a transfer calculation cannot publish over a busy transfer minimum', async () => {
  const { buyer, planner, calculate } = await transferCalculationFixture();
  const edit = await buyer.beginQuantity({ kind: 'transfer-minimum' }, () => {});
  await expect(calculate()).rejects.toThrow(/перемещен/);
  expect((await planner.load()).workspace!.data.rebalance.proposal).toBeNull();
  await edit.cancel();
});

test('an order saved just before the calculation batch cannot be overwritten by its snapshot', async () => {
  const { buyer, planner, doc, calculate } = await transferCalculationFixture();
  const edit = await buyer.beginQuantity({ kind: 'order', branch: 'Получатель', skuCode: 'SKU1' }, () => {});
  doc.state.fail = async (item, phase) => {
    if (phase !== 'before' || item.recordId !== payloadHeaderId || item.kind !== 'update') return;
    doc.state.fail = undefined;
    await edit.save(23);
  };
  await expect(calculate()).rejects.toThrow();
  const result = (await planner.load()).workspace!.data;
  expect(result.edits[0]?.qty).toBe(23);
  expect(result.rebalance.proposal).toBeNull();
});
