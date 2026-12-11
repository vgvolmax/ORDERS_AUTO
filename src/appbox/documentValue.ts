// Working Document field mutations require a server-issued editing lease. A small header publishes a complete
// immutable generation in one mutation, even when the value spans many AppBox records.
import { blockBytes, rawLength, workspacePieces, type Block } from './workspaceBlocks';

export type Collection = 'work' | 'catalog' | 'invoices';

export interface DocSummary {
  id: string;
  title: string;
  role: 'owner' | 'edit' | 'view';
  revision: number;
  workspace?: { id: string; name: string };
  workspaceBase?: 'root' | 'session';
  workspaceSessionRole?: 'edit' | 'view';
}

export interface WorkingRecord {
  id: string;
  generation: string;
  revision: number;
  values: { payload: string };
  fieldRevisions: Record<string, number>;
}

export interface SeedRecord {
  collection: Collection;
  recordId: string;
  values: { payload: string };
}

export interface PayloadSnapshot<T> {
  document: DocSummary;
  value: T | null;
  records: WorkingRecord[];
}

type RecordCommand = {
  collection: Collection;
  commandId: string;
  recordId: string;
};

type Command = RecordCommand & (
  | { kind: 'insert'; values: { payload: string } }
  | { kind: 'update'; generation: string; fields: Array<{ field: 'payload'; value: string; baseRevision: number; leaseToken: string }> }
  | { kind: 'delete'; generation: string; baseRevision: number }
);

type DocumentPageQuery = {
  collection: Collection;
  limit?: number;
  after?: string;
  revision?: number;
};
type DocumentPage = { document: DocSummary; records: WorkingRecord[]; next: string | null };
export type FieldAddress = { collection: Collection; recordId: string; field: 'payload' };
export type FieldLeaseAddress = FieldAddress & { generation: string };
export type Receipt = { revision: number; replayed?: boolean };
export interface FieldLease {
  token: string;
  record: WorkingRecord;
  pending: boolean;
  save(value: string): Promise<Receipt>;
  retrySave(): Promise<Receipt>;
  cancel(): Promise<unknown>;
  finish(): void;
}
export interface DocumentChanges {
  revision: number;
  role: DocSummary['role'];
  resync: boolean;
  busyFields: FieldAddress[];
  changes: { collection?: Collection; recordId?: string; kind: string; revision: number }[];
}

export interface WorkingSession {
  id: string;
  title: string;
  updatedAt: number;
}

export interface WorkingDocumentStore {
  read(query: DocumentPageQuery): Promise<DocumentPage>;
  command(input: Command): Promise<Receipt>;
  beginEdit?(address: FieldLeaseAddress, onLost?: (error: Error) => void): Promise<FieldLease>;
  editField?(input: { action: 'renew'; token: string }): Promise<unknown>;
  changes?(after: number): Promise<DocumentChanges>;
  watchChanges?(options: {
    revision: () => number;
    onChange: (changes: DocumentChanges) => void;
    onError?: (error: Error) => void;
  }): { stop(): void; refresh(): Promise<void> };
}

export async function beginPayloadEdit(
  store: WorkingDocumentStore, collection: Collection, row: WorkingRecord, onLost?: (error: Error) => void,
): Promise<FieldLease> {
  if (!store.beginEdit) throw new Error('Для редактирования общей базы обновите AppBox.');
  return store.beginEdit({ collection, recordId: row.id, generation: row.generation, field: 'payload' }, onLost);
}

export interface WorkingDocumentBridge extends WorkingDocumentStore {
  base?: WorkingDocumentStore;
  listSessions?(query?: { after?: string; limit?: number }): Promise<{
    items: WorkingSession[];
    next: string | null;
  }>;
  readSession?(query: DocumentPageQuery & { documentId: string }): Promise<DocumentPage>;
  openSession?(input: { documentId: string }): Promise<{ documentId: string }>;
  source(name: string, page?: { after?: string; sourceId?: string; revision?: number }): Promise<{
    id: string;
    revision: number;
    items: Array<{ recordId: string; values: { payload: string } }>;
    next: string | null;
  }>;
  openOrCreate(input: {
    commandId: string;
    title: string;
    intakeKey: string;
    initialData: { formatVersion: 1; records: SeedRecord[] };
  }): Promise<{ document: DocSummary; replayed: boolean }>;
}

const addressedRecordSpaces = {
  cells: { prefix: '00000000-0001-8', start: '00000000-0001-7fff-bfff-ffffffffffff' },
  workspace: { prefix: '00000000-0002-8', start: '00000000-0002-7fff-bfff-ffffffffffff' },
  conditions: { prefix: '00000000-0003-8', start: '00000000-0003-7fff-bfff-ffffffffffff' },
} as const;
const workAddressedSpaces = Object.values(addressedRecordSpaces);
export const isAddressedRecord = (id: string) => workAddressedSpaces.some(({ prefix }) => id.startsWith(prefix));

export async function beginAddressedEdit(store: WorkingDocumentStore, collection: Collection, key: string,
  marker: string, matches: (row: WorkingRecord) => boolean, onLost?: (error: Error) => void,
  space: keyof typeof addressedRecordSpaces = 'cells', knownRecords?: readonly WorkingRecord[],
): Promise<FieldLease> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  const hex = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  const id = `${addressedRecordSpaces[space].prefix}${hex.slice(0, 3)}-${(8 + (hash[1]! & 3)).toString(16)}${hex.slice(3, 6)}-${hex.slice(6, 17)}1`;
  async function find() {
    const page = await store.read({ collection, limit: 1, after: precedingCursor(id)! });
    return page.records.find(row => row.id === id);
  }
  const cached = knownRecords?.find(row => row.id === id);
  if (cached && matches(cached)) {
    try {
      return await beginPayloadEdit(store, collection, cached, onLost);
    } catch (error) {
      if (!['RECORD_CHANGED', 'RECORD_NOT_FOUND'].includes(String(documentErrorCode(error)))) throw error;
    }
  }
  let row = !knownRecords || cached ? await find() : undefined;
  if (!row) {
    try {
      await store.command({ kind: 'insert', collection, commandId: crypto.randomUUID(), recordId: id, values: { payload: marker } });
    } catch (error) {
      row = await find();
      if (!row) throw error;
    }
    row ??= await find();
  }
  if (!row || !matches(row)) throw new Error('AppBox не смог открыть поле для редактирования.');
  return beginPayloadEdit(store, collection, row, onLost);
}
export const payloadHeaderId = '00000000-0000-4000-8000-000000000001';
const format = 'orders-auto-gzip-blocks-1';

const maxFieldLength = 50_000;
const maxFieldBytes = 64 * 1024;
const maxDocumentBytes = 20 * 1024 * 1024;
const maxDocumentRecords = 10_000;
const attempts = 3;
const writeBatchSize = 4;
const encoder = new TextEncoder();
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
type Section = [name: string | null, ids: string[]];
type Header = { format: typeof format; sections: Section[] };
type PayloadRow = { id: string; values: { payload: string } };

class UnknownWrite extends Error {
  constructor(cause: unknown) {
    super('AppBox не подтвердил сохранение. Обновите сеанс перед повторной правкой.', { cause });
  }
}

export function documentErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function retryable(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  return typeof status !== 'number' || status === 0 || status === 408 || status === 429 || status >= 500;
}

async function write(api: WorkingDocumentStore, command: Command, beforeRetry?: () => Promise<void>) {
  try {
    return await api.command(command);
  } catch (error) {
    if (!retryable(error)) throw error;
    // The first write may have arrived before the retry. AppBox returns the same receipt for
    // the same command id and contents instead of applying the mutation twice.
    try {
      await beforeRetry?.();
      return await api.command(command);
    } catch (outcome) {
      throw new UnknownWrite(outcome);
    }
  }
}

export class PayloadCorruptionError extends Error {
  constructor(cause?: unknown) {
    super('Данные рабочего документа AppBox повреждены или имеют неизвестный формат.', { cause });
  }
}

function parseHeader(payload: string): Header {
  try {
    if (payload.length > maxFieldLength) throw new PayloadCorruptionError();
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null || !('format' in parsed) || parsed.format !== format ||
        !('sections' in parsed) || !Array.isArray(parsed.sections)) throw new PayloadCorruptionError();
    const names = new Set<string | null>();
    for (const section of parsed.sections) {
      if (!Array.isArray(section) || section.length !== 2 ||
          (section[0] !== null && typeof section[0] !== 'string') || names.has(section[0]) ||
          (section[0] === null && parsed.sections.length !== 1) ||
          !Array.isArray(section[1]) || !section[1].length ||
          !section[1].every((id) => typeof id === 'string' && uuid.test(id) && id !== payloadHeaderId))
        throw new PayloadCorruptionError();
      names.add(section[0]);
    }
    return parsed as Header;
  } catch (error) {
    throw new PayloadCorruptionError(error);
  }
}

function inputStream(bytes: Uint8Array<ArrayBuffer>) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function compress(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const compressed = await new Response(inputStream(bytes).pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  return btoa(String.fromCharCode(...new Uint8Array(compressed)));
}

async function decompress(payload: string): Promise<Uint8Array[]> {
  if (payload.length > maxFieldLength) throw new PayloadCorruptionError();
  const encoded = Uint8Array.from(atob(payload), (symbol) => symbol.charCodeAt(0));
  const reader = inputStream(encoded).pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) return parts;
    length += next.value.byteLength;
    if (length > blockBytes) {
      await reader.cancel();
      throw new PayloadCorruptionError();
    }
    parts.push(next.value);
  }
}

// Keep decoded immutable records for incremental reads and for reusing a block
// at a different byte offset (for instance when revision 99 changes to 100).
const decodedBlocks = new WeakMap<PayloadRow, Uint8Array>();
async function blockBytesOf(row: PayloadRow) {
  const cached = decodedBlocks.get(row);
  if (cached) return cached;
  const parts = await decompress(row.values.payload);
  const bytes = parts.length === 1 ? parts[0]! : new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  if (parts.length > 1) {
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
  }
  decodedBlocks.set(row, bytes);
  return bytes;
}

type DecodedSections = Map<string | null, { ids: string[]; json: string; value: unknown }>;
const decodedSections = new WeakMap<object, DecodedSections>();

async function decode<T>(
  records: readonly PayloadRow[], fields?: readonly string[], sectionsRead?: DecodedSections,
  previous?: DecodedSections,
): Promise<T | null> {
  const rows = new Map(records.map(row => [row.id, row]));
  const payload = rows.get(payloadHeaderId)?.values.payload;
  if (payload === undefined) return null;
  try {
    const { sections } = parseHeader(payload);
    const entries: Array<[string, unknown]> = [];
    for (const [name, ids] of sections) {
      if (fields && name !== null && !fields.includes(name)) continue;
      const cached = previous?.get(name);
      let json: string;
      if (cached?.ids.length === ids.length && ids.every((id, i) => id === cached.ids[i])) {
        json = cached.json;
      } else {
        const reader = new TextDecoder('utf-8', { fatal: true });
        const parts: string[] = [];
        for (const id of ids) {
          const block = rows.get(id);
          if (block === undefined) throw new PayloadCorruptionError();
          if (name === 'workspace' || name === 'transferPlan' || name === 'postedTransfers') {
            parts.push(reader.decode(await blockBytesOf(block), { stream: true }));
          } else {
            for (const part of await decompress(block.values.payload)) parts.push(reader.decode(part, { stream: true }));
          }
        }
        parts.push(reader.decode());
        json = parts.join('');
      }
      const value: unknown = cached?.json === json ? cached.value : JSON.parse(json);
      sectionsRead?.set(name, { ids, json, value });
      if (name === null) return value as T;
      entries.push([name, value]);
    }
    return Object.fromEntries(entries) as T;
  } catch (error) {
    throw new PayloadCorruptionError(error);
  }
}

async function decodedSnapshot<T>(
  snapshot: Omit<PayloadSnapshot<T>, 'value'>, fields?: readonly string[], previous?: PayloadSnapshot<T>,
): Promise<PayloadSnapshot<T>> {
  const read: DecodedSections = new Map();
  const result = {
    ...snapshot,
    value: await decode<T>(snapshot.records, fields, read, previous && decodedSections.get(previous)),
  };
  decodedSections.set(result, read);
  return result;
}

function requireSpace(size: number, rows: number): void {
  if (size > maxDocumentBytes || rows > maxDocumentRecords)
    throw new Error('Данные не помещаются в рабочий документ AppBox. Уменьшите объём отчёта.');
}

function recordBytes(payload: string): number {
  // Store accounts for values_json and field revisions. Reserve the largest safe revision.
  const valueBytes = encoder.encode(JSON.stringify(payload)).byteLength;
  if (payload.length > maxFieldLength || valueBytes > maxFieldBytes)
    throw new Error('Слишком большой блок данных рабочего документа AppBox.');
  return valueBytes + '{"payload":}'.length + '{"payload":9007199254740991}'.length;
}

function serializedSections(
  value: unknown, collection: Collection, previous?: DecodedSections,
): Array<[string | null, string]> {
  if (collection === 'work' && value && typeof value === 'object' &&
      'workspace' in value && 'files' in value && Array.isArray(value.files)) {
    // The work payload is a plain DTO. Large immutable sections such as the raw
    // imports can keep their previous JSON when only the working state changes.
    return Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .flatMap(([name, section]) => {
        const cached = previous?.get(name);
        const json = cached && cached.value === section ? cached.json : JSON.stringify(section);
        return json === undefined ? [] : [[name, json]];
      });
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('Рабочее значение AppBox должно поддерживать JSON.');
  // Split the serialized representation so other large top-level fields stay reusable
  // when the value of a small field changes. JSON itself applies the normal DTO rules.
  if (!json.startsWith('{')) return [[null, json]];
  return Object.entries(JSON.parse(json) as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, section]) => [name, JSON.stringify(section)]);
}

async function prepare(
  collection: Collection, value: unknown, current: readonly WorkingRecord[] = [],
  previous?: { header: Header; sections: DecodedSections | undefined },
  fixedWorkspace = false,
) {
  const byPayload = new Map(current.map(({ id, values }) => [values.payload, id]));
  const staged: SeedRecord[] = [];
  const sections: Section[] = [];
  const previousIds = new Map(previous?.header.sections);
  const records = new Map(current.map(row => [row.id, row]));
  for (const [name, json] of serializedSections(value, collection, previous?.sections)) {
    const savedIds = previousIds.get(name);
    if (savedIds && !(fixedWorkspace && name === 'workspace') && previous?.sections?.get(name)?.json === json) {
      sections.push([name, savedIds]);
      continue;
    }
    const bytes = encoder.encode(json);
    const ids: string[] = [];
    const previousBody = !fixedWorkspace && collection === 'work' && name === 'workspace'
      ? new Set([...(savedIds ?? []), ...(previousIds.get('transferPlan') ?? []),
        ...(previousIds.get('postedTransfers') ?? [])]) : null;
    const candidates: Block[] = [];
    for (const id of previousBody ?? []) {
      const row = records.get(id);
      const saved = row && decodedBlocks.get(row);
      if (saved) candidates.push({ id, bytes: saved });
    }
    const pieces = candidates.length ? workspacePieces(bytes, candidates) : [bytes];
    for (const piece of pieces) {
      if (typeof piece === 'string') {
        ids.push(piece);
        continue;
      }
      for (let offset = 0; offset < piece.length; offset += blockBytes) {
        const payload = await compress(piece.slice(offset, offset + blockBytes));
        let id = byPayload.get(payload);
        if (!id) {
          id = crypto.randomUUID();
          byPayload.set(payload, id);
          staged.push({ collection, recordId: id, values: { payload } });
        }
        ids.push(id);
      }
    }
    sections.push([name, ids]);
  }
  return generation(sections, staged);
}

function generation(sections: Section[], staged: SeedRecord[]) {
  const header = { format, sections } satisfies Header;
  const payload = JSON.stringify(header);
  const stagedBytes = staged.reduce((sum, row) => sum + recordBytes(row.values.payload), 0);
  const headerBytes = recordBytes(payload);
  return { header, payload, staged, stagedBytes, headerBytes };
}

export async function pinned<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (documentErrorCode(error) !== 'DOCUMENT_CHANGED' || attempt === attempts) throw error;
    }
  }
}

function demandProgress(seen: Set<string>, cursor: string): void {
  if (seen.has(cursor)) throw new PayloadCorruptionError();
  seen.add(cursor);
}

function readRecords(api: Pick<WorkingDocumentBridge, 'read'>, collection: Collection) {
  return pinned(async () => {
    const first = await api.read({ collection, limit: 50 });
    const records = [...first.records];
    const seen = new Set<string>();
    let next = first.next;
    while (next) {
      demandProgress(seen, next);
      const page = await api.read({ collection, limit: 50, after: next, revision: first.document.revision });
      records.push(...page.records);
      next = page.next;
    }
    return { document: first.document, records };
  });
}

export async function readPayload<T>(
  api: Pick<WorkingDocumentBridge, 'read'>, collection: Collection, fields?: readonly string[],
): Promise<PayloadSnapshot<T>> {
  const snapshot = await readRecords(api, collection);
  return decodedSnapshot<T>(snapshot, fields);
}

export function precedingCursor(id: string): string | null {
  const end = Number.parseInt(id.slice(-12), 16);
  if (!end) return null;
  return id.slice(0, -12) + (end - 1).toString(16).padStart(12, '0');
}

/** Match the active generation at the server, then reuse its immutable chunks locally. */
export async function readUpdatedPayload<T>(
  api: Pick<WorkingDocumentBridge, 'read' | 'changes'>, collection: Collection, previous: PayloadSnapshot<T>,
): Promise<PayloadSnapshot<T>> {
  const rows = await updatedRecords(api, collection, previous.records, previous.document.id, 8, api.changes ? previous.document.revision : undefined);
  if (rows.records === previous.records) {
    const result = { ...rows, value: previous.value };
    const sections = decodedSections.get(previous);
    if (sections) decodedSections.set(result, sections);
    return result;
  }
  return decodedSnapshot<T>(rows, undefined, previous);
}

async function readChangedAddressedRows(
  api: Pick<WorkingDocumentStore, 'read' | 'changes'>,
  collection: Collection,
  records: WorkingRecord[],
  previousRevision: number,
  revision: number,
) {
  const changeSet = await api.changes?.(previousRevision).catch(() => undefined);
  if (!changeSet || changeSet.resync || changeSet.revision !== revision || !changeSet.changes.length) return null;
  const changes = new Map<string, DocumentChanges['changes'][number]>();
  for (const change of changeSet.changes) {
    if (change.collection !== collection || !change.recordId || !isAddressedRecord(change.recordId)) continue;
    const previous = changes.get(change.recordId);
    if (!previous || previous.revision <= change.revision) changes.set(change.recordId, change);
  }
  if (changes.size > 8) return null;
  const updated = new Map(records.filter(row => isAddressedRecord(row.id)).map(row => [row.id, row]));
  const rows = await Promise.all([...changes].map(async ([id, change]) => {
    if (change.kind === 'delete') return { id };
    const after = precedingCursor(id);
    if (!after) return null;
    const page = await api.read({ collection, revision, after, limit: 1 });
    const row = page.records.find(item => item.id === id);
    return row && { id, row };
  }));
  for (const item of rows) {
    if (!item) return null;
    if (item.row) updated.set(item.id, item.row);
    else updated.delete(item.id);
  }
  return [...updated.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function updatedRecords(
  api: Pick<WorkingDocumentBridge, 'read' | 'changes'>, collection: Collection, records: WorkingRecord[],
  documentId: string, maxMissing = 8, previousRevision?: number,
) {
  const updated = await pinned(async () => {
    const head = await api.read({ collection, limit: 1 });
    const first = head.records[0];
    if (head.document.id !== documentId || first?.id !== payloadHeaderId) return null;
    if (previousRevision === head.document.revision) return { document: head.document, records };
    const ids = [...chunkIds(parseHeader(first.values.payload))];
    const blocks = new Map(records.map((record) => [record.id, record]));
    const missing = ids.filter((id) => !blocks.has(id));
    // When many chunks changed, a paged read is cheaper than requesting them individually.
    if (missing.length > maxMissing || missing.some((id) => precedingCursor(id) === null)) return null;
    const fetchBlocks = Promise.all(missing.map(async (id) => {
      const after = precedingCursor(id)!;
      const page = await api.read({ collection, limit: 1, after, revision: head.document.revision });
      return page.records.find((row) => row.id === id);
    }));
    const [fetched, changed] = await Promise.all([
      fetchBlocks,
      collection !== 'invoices' && previousRevision !== undefined
        ? readChangedAddressedRows(api, collection, records, previousRevision, head.document.revision)
        : null,
    ]);
    if (fetched.some((row) => !row)) return null;
    for (const row of fetched) if (row) blocks.set(row.id, row);
    let addressedRows: WorkingRecord[] = [];
    if (collection !== 'invoices' && previousRevision !== undefined) {
      const spaces = collection === 'work' ? workAddressedSpaces : [addressedRecordSpaces.cells];
      addressedRows = changed ?? (await Promise.all(spaces.map(async ({ prefix, start }) => {
        const rows: WorkingRecord[] = [];
        const matches = (row: WorkingRecord) => row.id.startsWith(prefix);
        let after: string | null = start;
        const seen = new Set<string>();
        let limit = records.some(matches) ? 50 : 1;
        while (after) {
          demandProgress(seen, after);
          const page = await api.read({ collection, after, limit, revision: head.document.revision });
          for (const row of page.records) {
            if (!matches(row)) break;
            rows.push(row);
          }
          after = page.records.every(matches) ? page.next : null;
          limit = 50;
        }
        return rows;
      }))).flat();
    }
    return { document: head.document, records: [first, ...ids.map((id) => blocks.get(id)!), ...addressedRows] };
  });
  return updated ?? readRecords(api, collection);
}

export async function readSourcePayload<T>(api: WorkingDocumentBridge, name: string): Promise<{
  value: T | null;
  revision: number;
  id: string;
}> {
  const { id, revision, records } = await pinned(async () => {
    const first = await api.source(name);
    const items = [...first.items];
    const seen = new Set<string>();
    let next = first.next;
    while (next) {
      demandProgress(seen, next);
      const page = await api.source(name, { after: next, revision: first.revision, sourceId: first.id });
      items.push(...page.items);
      next = page.next;
    }
    return {
      id: first.id, revision: first.revision,
      records: items.map(({ recordId: id, values }) => ({ id, values })),
    };
  });
  return { id, revision, value: await decode<T>(records) };
}

export async function seedPayload<T>(collection: Collection, value: T): Promise<SeedRecord[]> {
  const { payload, staged, stagedBytes, headerBytes } = await prepare(collection, value);
  requireSpace(stagedBytes + headerBytes, staged.length + 1);
  return [{ collection, recordId: payloadHeaderId, values: { payload } }, ...staged];
}

function chunkIds(header: Header): Set<string> {
  return new Set(header.sections.flatMap(([, ids]) => ids));
}

const retryCleanupLimit = 16;
const deferredCleanup = new WeakMap<WorkingDocumentStore, Map<Collection, Map<string, WorkingRecord>>>();

export async function reclaim(api: WorkingDocumentStore, collection: Collection, obsolete: readonly WorkingRecord[]) {
  if (!obsolete.length) return;
  const collections = deferredCleanup.get(api) ?? new Map<Collection, Map<string, WorkingRecord>>();
  deferredCleanup.set(api, collections);
  const deferred = collections.get(collection) ?? new Map<string, WorkingRecord>();
  collections.set(collection, deferred);
  for (let index = 0; index < obsolete.length; index += writeBatchSize) {
    // A cleanup failure cannot roll back a generation already known to be committed.
    await Promise.all(obsolete.slice(index, index + writeBatchSize).map(async record => {
      try {
        await write(api, { kind: 'delete', commandId: crypto.randomUUID(), collection, recordId: record.id,
          generation: record.generation, baseRevision: record.revision });
      } catch (error) {
        const code = documentErrorCode(error);
        if (code !== 'RECORD_CHANGED' && code !== 'RECORD_NOT_FOUND') deferred.set(record.id, record);
      }
    }));
  }
}

async function retryCleanup(api: WorkingDocumentStore, collection: Collection) {
  const deferred = deferredCleanup.get(api)?.get(collection);
  if (!deferred?.size) return;
  // Retry only records identified by an earlier confirmed publication or
  // failed staging operation. Another editor's staged blocks are left alone.
  const batch = [...deferred.values()].slice(0, retryCleanupLimit);
  for (const { id } of batch) deferred.delete(id);
  await reclaim(api, collection, batch);
}

async function reclaimStaged(
  api: WorkingDocumentStore, collection: Collection, staged: ReadonlyMap<string, string>,
): Promise<void> {
  if (!staged.size) return;
  try {
    const { records } = await readRecords(api, collection);
    const head = records.find(row => row.id === payloadHeaderId);
    const live = head && chunkIds(parseHeader(head.values.payload));
    await reclaim(api, collection, records.filter(({ id, values }) => !live?.has(id) && staged.get(id) === values.payload));
  } catch {
    // Unreferenced chunks are never loaded by a reader, including if cleanup is offline.
  }
}

export async function savePayload<T>(
  api: WorkingDocumentStore, collection: Collection, previous: PayloadSnapshot<unknown>, value: T,
  awaitReceipt?: (replay: () => Promise<number | undefined>) => Promise<number>,
  beforePublish?: () => Promise<void>,
): Promise<number> {
  if (previous.document.role === 'view') throw new Error('Рабочий документ доступен только для просмотра.');
  await retryCleanup(api, collection);
  const plan = (snapshot: PayloadSnapshot<unknown>, fixed = false) => {
    const header = snapshot.records.find(row => row.id === payloadHeaderId);
    const parsed = header && parseHeader(header.values.payload);
    const live = parsed && chunkIds(parsed);
    return prepare(collection, value, snapshot.records.filter(row => live?.has(row.id)),
      parsed && { header: parsed, sections: decodedSections.get(snapshot) }, fixed);
  };
  let next = await plan(previous);
  if (collection === 'work' && requiresLegacyAlignment(previous.records, next)) {
    const fixed = await plan(previous, true);
    if (previous.records.reduce((n, r) => n + recordBytes(r.values.payload), 0) +
        fixed.stagedBytes + fixed.headerBytes > maxDocumentBytes ||
        previous.records.length + fixed.staged.length > maxDocumentRecords) {
      previous = await alignForLegacyWrite(api, previous, value);
      next = await plan(previous, true);
    } else next = fixed;
  }
  return publishGeneration(api, collection, previous.records, next, awaitReceipt, beforePublish);
}

type Generation = ReturnType<typeof generation>;

function requiresLegacyAlignment(records: WorkingRecord[], next: Generation) {
  const body = next.header.sections.find(([name]) => name === 'workspace')?.[1];
  if (!body || body.length < 2) return false;
  const payloads = new Map(records.map(row => [row.id, row.values.payload]));
  for (const row of next.staged) payloads.set(row.recordId, row.values.payload);
  const live = chunkIds(next.header);
  let liveBytes = next.headerBytes;
  for (const id of live) liveBytes += recordBytes(payloads.get(id)!);
  if (liveBytes * 2 + maxFieldBytes * 2 < maxDocumentBytes && live.size * 2 + 3 < maxDocumentRecords)
    return false;
  let offset = 0, shiftedBytes = 0, shiftedBlocks = 0;
  for (const [i, id] of body.entries()) {
    const payload = payloads.get(id)!;
    const length = rawLength(payload);
    if (offset % blockBytes || (length !== blockBytes && i !== body.length - 1)) {
      shiftedBytes += recordBytes(payload);
      shiftedBlocks++;
    }
    offset += length;
  }
  return shiftedBlocks > 0 && (liveBytes + shiftedBytes + 2 * maxFieldBytes > maxDocumentBytes ||
    live.size + shiftedBlocks + 3 > maxDocumentRecords);
}

// Near quota the released writer needs its fixed block boundaries. Publish
// equivalent partitions of the OLD JSON in bounded batches before the business
// commit. Readers always see the previous complete report until its final CAS.
async function alignForLegacyWrite(
  api: WorkingDocumentStore, snapshot: PayloadSnapshot<unknown>, value: unknown,
): Promise<PayloadSnapshot<unknown>> {
  const json = JSON.stringify((value as { workspace: unknown }).workspace);
  const target = encoder.encode(json);
  const blocks: Block[] = [];
  for (let at = 0; at < target.length; at += blockBytes)
    blocks.push({ id: String(blocks.length), bytes: target.subarray(at, at + blockBytes) });
  const oldSections = decodedSections.get(snapshot);
  let records = snapshot.records;
  for (const name of ['workspace', 'transferPlan', 'postedTransfers']) {
    const old = oldSections?.get(name);
    if (!old) continue;
    const bytes = encoder.encode(old.json);
    let at = 0, run = 0;
    async function flush() {
      if (!run) return;
      records = await alignRange(api, snapshot.document.id, records, name, bytes,
        at - run * blockBytes, at);
      run = 0;
    }
    const free = maxDocumentBytes - records.reduce((sum, row) => sum + recordBytes(row.values.payload), 0);
    const batch = Math.max(1, Math.min(16, Math.floor(free / maxFieldBytes) - 2));
    for (const piece of workspacePieces(bytes, blocks)) {
      const length = typeof piece === 'string' ? blocks[Number(piece)]!.bytes.length : piece.length;
      if (typeof piece === 'string' && length === blockBytes) {
        run++;
        at += length;
        if (run === batch) await flush();
      } else {
        await flush();
        at += length;
      }
    }
    await flush();
  }
  const aligned = { ...snapshot, records };
  if (oldSections) decodedSections.set(aligned, oldSections);
  return aligned;
}

async function alignRange(
  api: WorkingDocumentStore, documentId: string, records: WorkingRecord[], name: string,
  bytes: Uint8Array, from: number, to: number,
) {
  const head = records.find(row => row.id === payloadHeaderId)!;
  const header = parseHeader(head.values.payload);
  const section = header.sections.find(([key]) => key === name)!;
  const ids = section[1];
  const byId = new Map(records.map(row => [row.id, row.values.payload]));
  let start = 0, first = 0;
  while (start + rawLength(byId.get(ids[first]!)!) <= from)
    start += rawLength(byId.get(ids[first++]!)!);
  let end = start, last = first, aligned = start === from;
  while (end < to) {
    const length = rawLength(byId.get(ids[last++]!)!);
    aligned = aligned && length === blockBytes;
    end += length;
  }
  if (aligned && end === to) return records;
  const byPayload = new Map([...chunkIds(header)].map(id => [byId.get(id)!, id]));
  const staged: SeedRecord[] = [];
  const replacement: string[] = [];
  async function add(left: number, right: number) {
    if (left === right) return;
    const payload = await compress(bytes.slice(left, right));
    let id = byPayload.get(payload);
    if (!id) {
      id = crypto.randomUUID();
      staged.push({ collection: 'work', recordId: id, values: { payload } });
      byPayload.set(payload, id);
    }
    replacement.push(id);
  }
  await add(start, from);
  for (let pos = from; pos < to; pos += blockBytes) await add(pos, pos + blockBytes);
  await add(to, end);
  section[1] = [...ids.slice(0, first), ...replacement, ...ids.slice(last)];
  const revision = await publishGeneration(api, 'work', records, generation(header.sections, staged));
  const next = await updatedRecords(api, 'work', records, documentId, replacement.length);
  if (next.records.find(row => row.id === payloadHeaderId)?.fieldRevisions.payload !== revision)
    throw Object.assign(new Error('Workspace changed during save'), { code: 'FIELD_REVISION_CHANGED' });
  return next.records;
}

async function publishGeneration(
  api: WorkingDocumentStore, collection: Collection, records: WorkingRecord[], next: Generation,
  awaitReceipt?: (replay: () => Promise<number | undefined>) => Promise<number>,
  beforePublish?: () => Promise<void>,
) {
  const priorHeader = records.find(({ id }) => id === payloadHeaderId);
  const activeIds = priorHeader && chunkIds(parseHeader(priorHeader.values.payload));
  const active = records.filter(row => activeIds?.has(row.id));
  if (priorHeader?.values.payload === next.payload) return priorHeader.fieldRevisions.payload ?? priorHeader.revision;

  const priorBytes = records.reduce((total, row) => total + recordBytes(row.values.payload), 0);
  requireSpace(
    priorBytes + next.stagedBytes + Math.max(0, next.headerBytes - (priorHeader ? recordBytes(priorHeader.values.payload) : 0)),
    records.length + next.staged.length + (priorHeader ? 0 : 1),
  );
  const attempted = new Map<string, string>();
  try {
    for (let index = 0; index < next.staged.length; index += writeBatchSize) {
      const group = next.staged.slice(index, index + writeBatchSize);
      for (const { recordId, values } of group) attempted.set(recordId, values.payload);
      const result = await Promise.allSettled(group.map(({ recordId, values }) => write(api, {
        kind: 'insert', commandId: crypto.randomUUID(), collection, recordId, values,
      })));
      const failed = result.find((outcome) => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  } catch (error) {
    await reclaimStaged(api, collection, attempted);
    throw error;
  }

  const headerRecord = { commandId: crypto.randomUUID(), collection, recordId: payloadHeaderId };
  let edit: FieldLease | undefined;
  const command: Command = { ...headerRecord, kind: 'insert', values: { payload: next.payload } };
  const retryPublish = () => edit ? edit.retrySave() : api.command(command);
  let revision: number;
  try {
    if (priorHeader) {
      edit = await beginPayloadEdit(api, collection, priorHeader);
      if (edit.record.fieldRevisions.payload !== priorHeader.fieldRevisions.payload)
        throw Object.assign(new Error('Рабочий документ изменился перед сохранением.'), { code: 'FIELD_REVISION_CHANGED' });
      await beforePublish?.();
      try {
        revision = (await edit.save(next.payload)).revision;
      } catch (error) {
        if (!edit.pending) throw error;
        // Invoice publication is tied to a separate, expiring source reservation.
        try {
          if (collection === 'invoices') await beforePublish?.();
          revision = (await retryPublish()).revision;
        } catch (outcome) {
          if (!edit.pending) throw outcome;
          throw new UnknownWrite(outcome);
        }
      }
    } else {
      await beforePublish?.();
      revision = (await write(api, command, beforePublish)).revision;
    }
  } catch (error) {
    if (!(error instanceof UnknownWrite)) {
      await edit?.cancel().catch(() => edit?.finish());
      await reclaimStaged(api, collection, attempted);
      throw error;
    }
    // A timeout may hide a successful header swap. Verify its exact contents before cleanup.
    const snapshot = await readRecords(api, collection).catch(() => null);
    const saved = snapshot?.records.find(({ id }) => id === payloadHeaderId);
    if (saved?.values.payload === next.payload) {
      edit?.finish();
      revision = saved.fieldRevisions.payload ?? saved.revision;
    }
    else {
      if (!awaitReceipt) {
        edit?.finish();
        throw error;
      }
      // A newer generation can hide a successfully committed earlier command in a read.
      // Ask AppBox for the receipt using the original immutable command.
      try {
        revision = await awaitReceipt(async () => {
          if (collection === 'invoices') await beforePublish?.();
          try {
            return (await retryPublish()).revision;
          } catch (reason) {
            if (['FIELD_REVISION_CHANGED', 'RECORD_CHANGED', 'RECORD_EXISTS', 'LEASE_LOST', 'FIELD_BUSY'].includes(String(documentErrorCode(reason))))
              throw reason;
            return undefined;
          }
        });
      } catch (rejection) {
        await edit?.cancel().catch(() => edit?.finish());
        // A rejected recovery can leave the original command in flight. Its
        // blocks must remain readable if that command has published the header.
        throw rejection;
      }
    }
  }
  const nextIds = chunkIds(next.header);
  await reclaim(api, collection, active.filter(({ id }) => !nextIds.has(id)));
  return revision;
}
