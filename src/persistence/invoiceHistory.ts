import { ordersDocument, type InvoiceHistoryOverview } from '../appbox/ordersDocument';
import { invoiceHistoryOverlaps, lastInvoiceHistoryDocuments, type InvoiceHistoryRecord } from '../domain/invoiceHistory';
import { previewInvoiceHistory, type InvoiceHistoryImport } from '../domain/invoiceHistoryBackup';
import { assertTransferPostingAvailable } from '../domain/transferPosting';
import { WorkspaceConflictError, type ActiveWorkspace } from '../domain/workspace';
import { db } from './db';

const historyTransaction = (database: Awaited<ReturnType<typeof db>>) =>
  database.transaction(['invoiceHistory', 'workspaceMeta', 'workspaces'], 'readwrite');

async function checkWriteWorkspace(tx: ReturnType<typeof historyTransaction>, expected?: ActiveWorkspace) {
  const active = await tx.objectStore('workspaceMeta').get('main');
  if (expected && (active?.workspaceId !== expected.workspaceId || active.revision !== expected.revision))
    throw new WorkspaceConflictError('Сеанс изменился при сохранении сверки. Проверьте заказы и повторите действие.');
  const work = active && await tx.objectStore('workspaces').get(active.workspaceId);
  if (work) assertTransferPostingAvailable(work.data.rebalance);
}

export async function loadInvoiceHistory(): Promise<InvoiceHistoryRecord[]> {
  const shared = ordersDocument();
  if (shared) return shared.loadInvoiceHistory();
  const database = await db();
  try {
    return await database.getAll('invoiceHistory');
  } finally {
    database.close();
  }
}

export async function inspectInvoiceHistoryForExport() {
  const shared = ordersDocument();
  if (shared) return shared.inspectInvoiceHistoryForExport();

  async function read() {
    const database = await db();
    try {
      const tx = database.transaction(['invoiceHistory', 'workspaceMeta']);
      const [records, active] = await Promise.all([
        tx.objectStore('invoiceHistory').getAll(), tx.objectStore('workspaceMeta').get('main'),
      ]);
      await tx.done;
      // History entries are append-only and getAll reads them in key order.
      const version = JSON.stringify([active?.workspaceId, active?.revision,
        records.map(({ id, revisions }) => [id, revisions.length])]);
      return { records, version };
    } finally {
      database.close();
    }
  }

  const { records, version } = await read();
  return { records, isCurrent: async () => (await read()).version === version };
}

export async function loadInvoiceHistoryOverview(
  signal?: AbortSignal, refreshArchives?: boolean,
): Promise<InvoiceHistoryOverview> {
  const shared = ordersDocument();
  return shared ? shared.loadInvoiceHistoryOverview(signal, refreshArchives) : { records: await loadInvoiceHistory() };
}

export async function openInvoiceHistorySession(documentId: string) {
  const shared = ordersDocument();
  if (!shared) throw new Error('Открытие сессии доступно внутри AppBox.');
  return shared.openSession(documentId);
}

function validateAppend(records: InvoiceHistoryRecord[], record: InvoiceHistoryRecord, expectedRevisions: number) {
  const current = records.find(({ id }) => id === record.id);
  const overlap = invoiceHistoryOverlaps(records, record.sourceId, record.id, new Set(record.orderIds));
  if (overlap || (current?.revisions.length ?? 0) !== expectedRevisions) {
    throw new Error(overlap ? 'Часть заказов входит в другой комплект сверки. Откройте его из истории.'
      : 'История уже изменилась. Обновите её и повторите действие.');
  }
  const previousParty = lastInvoiceHistoryDocuments(current)?.supplier;
  const nextParty = lastInvoiceHistoryDocuments(record)?.supplier;
  if (previousParty && previousParty.inn !== nextParty?.inn) {
    throw new Error('ИНН сохранённой сверки изменить нельзя.');
  }
}

export async function appendInvoiceHistory(
  record: InvoiceHistoryRecord, expectedRevisions: number, expectedWorkspace?: ActiveWorkspace,
): Promise<InvoiceHistoryRecord[]> {
  const shared = ordersDocument();
  if (shared) return shared.changeInvoiceHistory((records) => {
    validateAppend(records, record, expectedRevisions);
    const next = [...records.filter(({ id }) => id !== record.id), record];
    return { records: next, result: next };
  }, expectedWorkspace);
  const database = await db();
  try {
    const tx = historyTransaction(database);
    const store = tx.objectStore('invoiceHistory');
    const records = await store.getAll();
    try {
      await checkWriteWorkspace(tx, expectedWorkspace);
      validateAppend(records, record, expectedRevisions);
    } catch (error) { await tx.done; throw error; }
    await store.put(record, record.id);
    await tx.done;
    return [...records.filter(({ id }) => id !== record.id), record];
  } finally {
    database.close();
  }
}

export async function restoreInvoiceHistory(incoming: InvoiceHistoryRecord[]): Promise<InvoiceHistoryImport> {
  const shared = ordersDocument();
  if (shared) return shared.changeInvoiceHistory((existing) => {
    const result = previewInvoiceHistory(existing, incoming);
    return { records: result.added.length ? [...existing, ...result.added] : existing, result };
  });
  const database = await db();
  try {
    const tx = historyTransaction(database);
    const store = tx.objectStore('invoiceHistory');
    const existing = await store.getAll();
    try { await checkWriteWorkspace(tx); }
    catch (error) { await tx.done; throw error; }
    const result = previewInvoiceHistory(existing, incoming);
    await Promise.all([...result.added.map((record) => store.add(record, record.id)), tx.done]);
    return result;
  } finally {
    database.close();
  }
}
