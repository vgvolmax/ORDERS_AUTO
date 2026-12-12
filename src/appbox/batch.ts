import type { Collection, FieldLease, Receipt, SeedRecord, WorkingRecord, WorkingDocumentStore } from './documentValue';

type Row = { collection: Collection; recordId: string; generation: string; baseRevision: number };
export type Dependency = Row & { scope?: 'base'; requireFree?: boolean };
export type BatchGuard = { checks?: Dependency[]; updates?: { edit: FieldLease; value: string }[] };
export type BatchInput = BatchGuard & { inserts?: SeedRecord[]; deletes?: Row[] };
export type PreparedBatch = Pick<FieldLease, 'pending' | 'retrySave'> & { save(): Promise<Receipt> };
export type AwaitReceipt = (retry: () => Promise<number | undefined>) => Promise<number>;
export type BeforePublish = () => Promise<BatchGuard | void>;

export function reference(collection: Collection, row: WorkingRecord): Row {
  return { collection, recordId: row.id, generation: row.generation, baseRevision: row.revision };
}

// Older bridges can still write one field. Never split a dependent action.
export function prepareWrite(store: WorkingDocumentStore, input: BatchInput): PreparedBatch {
  if (store.prepareBatch) return store.prepareBatch(input);
  const [first, second] = input.updates ?? [];
  if (!first || second || input.inserts?.length || input.deletes?.length || input.checks?.some(check => check.scope === 'base'))
    throw new Error('Для совместной записи обновите AppBox.');
  const { edit, value } = first;
  return {
    get pending() { return edit.pending; },
    save: () => edit.save(value),
    retrySave: () => edit.retrySave(),
  };
}

// Keep the original SDK operation alive until the host can identify its outcome.
// A replay must not re-read dependencies or create a second command.
export async function confirmedSave(operation: PreparedBatch, awaitReceipt?: AwaitReceipt) {
  try {
    return (await operation.save()).revision;
  } catch (error) {
    if (!operation.pending) throw error;
  }
  async function retry() {
    try {
      return (await operation.retrySave()).revision;
    } catch (error) {
      if (!operation.pending || !awaitReceipt) throw error;
    }
  }
  const revision = await retry();
  if (revision !== undefined) return revision;
  if (!awaitReceipt) throw new Error('Не удалось подтвердить сохранение.');
  return awaitReceipt(retry);
}
