import type { WorkspaceSaveOptions } from '../persistence/workspaces';
import type { Order } from '../domain/types';
import { confirmedSave, prepareWrite, reference, type BatchInput, type BeforePublish, type Dependency } from './batch';
import {
  applySharedCatalog, parseSharedCatalog, parseSharedCatalogShape, sharedCatalogFromLocal,
  type SharedSupplierCatalog,
} from '../domain/sharedSupplierCatalog';
import { applyCatalogChange, type CatalogBase, type CatalogChange } from '../domain/catalogChange';
import { isInvoiceHistory } from '../domain/invoiceHistoryBackup';
import type { InvoiceHistoryRecord } from '../domain/invoiceHistory';
import type { SupplierCatalog } from '../domain/supplierCatalog';
import { minMaxReportKey } from '../domain/minMaxReportKey';
import type {
  ActiveWorkspace, StoredWorkspace, WorkspaceData, RebalanceWorkspace, WorkspaceFile, WorkspaceView,
} from '../domain/workspace';
import { applyWorkspaceView, workspaceView, WorkspaceConflictError } from '../domain/workspace';
import { stateFromWorkspace } from '../app/workspaceSession';
import { attachSupplierCatalog } from '../app/catalogSession';
import { derive } from '../app/selectors';
import { getTransferAmountFilter } from '../domain/rebalancing';
import { isTransferConditionChange, type TransferConditionChange } from '../domain/rebalancing/transferConditions';
import { changedOrderIds } from '../domain/rebalanceWorkflow';
import { applyOrderQtyChange } from '../domain/orderWorkflow';
import { prepareOrderRecalculation, prepareTransferQuantityEdit } from '../app/rebalanceActions';
import {
  activeTransferPosting, assertTransferPostingAvailable, ordersNeedRecalculation,
} from '../domain/transferPosting';
import { createInitialState } from '../app/initialState';
import { applyQuantityCells, beginQuantityEdit, encodeReviewMask, foldedQuantityRecords, legacyCellPhase, quantityKey, quantityPayload, readQuantityCell, stockPayload, transferConditionPayload, type QuantityAddress, type QuantityEdit, type TransferStockAddress } from './editableCells';
import {
  assignmentPayload, assignmentPublication, beginAssignmentEdit, catalogPayloadRevision, catalogWithAssignments,
  hasBusyAssignment, legacyAssignmentPhase,
  type AssignmentEdit, type CatalogPayload,
} from './editableCatalog';
import { createAutosaveLifecycle } from './autosaveLifecycle';
import {
  beginPayloadEdit, documentErrorCode, isAddressedRecord, payloadHeaderId, PayloadCorruptionError, readPayload, readUpdatedPayload, readSourcePayload, reclaim, savePayload, seedPayload,
  type PayloadSnapshot, type Collection, type WorkingDocumentBridge, type WorkingRecord, type WorkingSession,
  type WorkingDocumentStore, type DocSummary, type FieldLease,
} from './documentValue';

type EncodedFile = Omit<WorkspaceFile, 'bytes'> & { base64: string };
type OrderDecisions = Pick<WorkspaceData, 'edits' | 'reviewedOrderIds' | 'exportedOrderIds'>;
type TransferWorkflow = Pick<RebalanceWorkspace, 'postedAt' | 'ordersApplied' | 'transferPosting'> & {
  pendingDecisions?: OrderDecisions;
  // Indices refer to the accepted ledger published by the same header.
  appliedRows?: (number | RebalanceWorkspace['accepted'][number])[];
};
interface WorkspacePayload {
  transferWorkflow?: TransferWorkflow;
  cellPhase?: string;
  workspace: StoredWorkspace | WorkspaceReport;
  transferPlan?: Omit<RebalanceWorkspace, 'selectedLineIds' | 'rejectedLineIds' | 'accepted' | 'acceptedRevision' |
    'postedAt' | 'ordersApplied' | 'transferPosting'>;
  transferSelection?: Pick<RebalanceWorkspace, 'selectedLineIds' | 'rejectedLineIds'>;
  postedTransfers?: Pick<RebalanceWorkspace, 'accepted' | 'acceptedRevision' | 'postedAt' | 'ordersApplied'>;
  workRevision?: Pick<StoredWorkspace, 'revision' | 'updatedAt'> & Pick<RebalanceWorkspace, 'transferPosting'>;
  files: EncodedFile[];
  catalog: SupplierCatalog | null;
  catalogSource: string | null;
}

type WorkspaceReport = Omit<StoredWorkspace, 'schemaVersion' | 'data' | 'revision' | 'updatedAt'> & {
  schemaVersion: 2;
  data: Omit<WorkspaceData, 'rebalance'>;
};

function storedWorkspace(value: StoredWorkspace): Pick<WorkspacePayload, 'workspace' | 'transferWorkflow'> {
  const clean = localViewFree(value);
  const { postedAt, ordersApplied, transferPosting, ...ledger } = clean.data.rebalance;
  if (!postedAt && !ordersApplied && !transferPosting) return { workspace: clean };
  const workflow: TransferWorkflow = { postedAt, ordersApplied, transferPosting };
  if (ordersApplied?.transfers) {
    const { transfers, ...applied } = ordersApplied;
    const positions = new Map(ledger.accepted.map((row, i) => [row.transferId, i]));
    workflow.ordersApplied = applied;
    workflow.appliedRows = transfers.map(row => {
      const i = positions.get(row.transferId);
      if (i === undefined) return row;
      const posted = ledger.accepted[i];
      return posted === row || JSON.stringify(posted) === JSON.stringify(row) ? i : row;
    });
  }
  const data = { ...clean.data, rebalance: ledger };
  // Older builds apply posted transfers immediately. Only when saved manual
  // quantities or approvals exist do they need a reconciled copy of those fields.
  // Keep the new client's decisions alongside it until the explicit recalculation.
  if (ordersNeedRecalculation(clean.data.rebalance) &&
      (data.edits.length || data.reviewedOrderIds.length || data.exportedOrderIds.length)) {
    const { edits, reviewedOrderIds, exportedOrderIds } = data;
    const { patch } = prepareOrderRecalculation(stateFromWorkspace(clean));
    if (patch.edits && patch.reviewedOrderIds && patch.exportedOrderIds &&
        (patch.edits.length !== edits.length || patch.reviewedOrderIds.length !== reviewedOrderIds.length ||
          patch.exportedOrderIds.length !== exportedOrderIds.length)) {
      workflow.pendingDecisions = { edits, reviewedOrderIds, exportedOrderIds };
      Object.assign(data, { edits: patch.edits, reviewedOrderIds: patch.reviewedOrderIds,
        exportedOrderIds: patch.exportedOrderIds });
    }
  }
  return { workspace: { ...clean, data }, transferWorkflow: workflow };
}

function joinWorkspace(value: WorkspacePayload): StoredWorkspace {
  const { workspace, transferPlan, transferSelection, postedTransfers, workRevision } = value;
  if (workspace?.schemaVersion === 1) {
    if (!value.transferWorkflow) return workspace;
    const { pendingDecisions, appliedRows, ...workflow } = value.transferWorkflow;
    if (appliedRows) {
      if (!workflow.ordersApplied) throw new Error('В сеансе отсутствует ревизия расчёта заказов.');
      const transfers = appliedRows.map(ref => {
        if (typeof ref !== 'number') return ref;
        const row = workspace.data.rebalance.accepted[ref];
        if (!row) throw new Error('Не удалось прочитать применённое перемещение.');
        return row;
      });
      workflow.ordersApplied = { ...workflow.ordersApplied, transfers };
    }
    return { ...workspace, data: { ...workspace.data, ...pendingDecisions,
      rebalance: { ...workspace.data.rebalance, ...workflow } } };
  }
  // Accept sessions saved by the earlier PR build, then publish the compatible layout on write.
  if (workspace?.schemaVersion !== 2 || !transferPlan || !transferSelection || !postedTransfers || !workRevision)
    throw new Error('Не удалось прочитать сеанс закупки в AppBox.');
  const { transferPosting, ...version } = workRevision;
  return {
    ...workspace, ...version, schemaVersion: 1,
    data: { ...workspace.data, rebalance: { ...transferPlan, ...transferSelection, ...postedTransfers, transferPosting } },
  };
}

export interface InvoiceHistoryOverview {
  records: InvoiceHistoryRecord[];
  currentRecords?: InvoiceHistoryRecord[];
  workspace?: {
    name: string;
    currentDocumentId: string;
    sessions: Map<string, string> | null;
    unreadableSessions?: string[];
  };
}

const catalogueAlias = 'supplier_catalog';
const defaultView = workspaceView(createInitialState());

function encodeFile({ bytes, ...file }: WorkspaceFile): EncodedFile {
  const data = new Uint8Array(bytes);
  const parts: string[] = [];
  for (let start = 0; start < data.length; start += 16384)
    parts.push(String.fromCharCode(...data.subarray(start, start + 16384)));
  return { ...file, base64: btoa(parts.join('')) };
}

function decodeFile({ base64, ...file }: EncodedFile): WorkspaceFile {
  const value = atob(base64);
  const data = Uint8Array.from(value, (char) => char.charCodeAt(0));
  return { ...file, bytes: data.buffer };
}

function localViewFree(workspace: StoredWorkspace): StoredWorkspace {
  const { previousActive: _previousActive, appBoxQuantityRevision: _quantityRevision, ...record } = workspace;
  return { ...record, data: applyWorkspaceView(record.data, defaultView) };
}

function isUnavailable(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'code' in error && error.code === 'DOCUMENT_SOURCE_UNAVAILABLE';
}

function isWriteConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error.code === 'DEPENDENCY_CHANGED' || error.code === 'FIELD_REVISION_CHANGED' || error.code === 'RECORD_CHANGED' || error.code === 'RECORD_EXISTS');
}

function payloadRevision(records: readonly WorkingRecord[]): number | null {
  return records.find(({ id }) => id === payloadHeaderId)?.fieldRevisions.payload ?? null;
}

const archiveCacheMs = 30_000;
const archiveReadBatch = 6;
const staleInvoiceSource = 'Сеанс изменился при сохранении сверки. Проверьте заказы и повторите действие.';

function invoiceRecords(value: unknown): InvoiceHistoryRecord[] {
  if (value === null) return [];
  if (!isInvoiceHistory(value)) throw new PayloadCorruptionError();
  return value;
}

function assertInvoiceWriteRole(document: DocSummary) {
  if (document.role === 'view' || document.workspaceSessionRole === 'view')
    throw new Error('История сверки доступна только для просмотра.');
}

export class OrdersDocument {
  readonly saves = createAutosaveLifecycle();
  private view: WorkspaceView | undefined;
  private savedHeader: number | null = null;
  private savedWorkRevision: number | undefined;
  private cellKeys = new Map<string, string>();
  private busyCells = new Set<string>();
  private conditionSaves = new Map<TransferConditionChange['field'], Promise<void>>();
  private lastWorkRead: PayloadSnapshot<WorkspacePayload> | null = null;
  private source: { id: string; revision: number } | null = null;
  private ownedCatalog = false;
  private personalCatalog = false;
  private savedCatalogHeader: number | null = null;
  private savedCatalogDocumentRevision = 0;
  private lastCatalogRead?: { store: WorkingDocumentStore; snapshot: PayloadSnapshot<CatalogPayload> };
  private revokedSource = false;
  private workspaceCatalog = false;
  private catalogRole: DocSummary['role'] | undefined;
  private documentRole?: DocSummary['role'];
  private workspaceSessionRole?: DocSummary['workspaceSessionRole'];
  private activeSessionHeader: number | null = null;
  private activeSession?: {
    document: DocSummary;
    workspace: StoredWorkspace | null;
    catalog: SupplierCatalog | null;
    sourceUnavailable: boolean;
    catalogReadOnly: boolean;
    workspaceCatalog: boolean;
    catalogRevision: number | null;
    sourceConnected: boolean;
  };
  private currentDocumentId?: string;
  private invoiceSnapshots = new Map<string, { revision: number | null; records: InvoiceHistoryRecord[] }>();
  private archiveInvoices = new Map<string, {
    updatedAt: number; readAt: number; documentId: string; records: InvoiceHistoryRecord[];
  }>();
  private reportKeys = new Map<string, string | null>();
  catalog: SupplierCatalog | null = null;

  constructor(private readonly api: WorkingDocumentBridge) {}

  private async publishPayload<T>(
    collection: Collection, previous: PayloadSnapshot<unknown>, value: T, store: WorkingDocumentStore = this.api,
    beforePublish?: BeforePublish,
  ) {
    const revision = await savePayload(store, collection, previous, value, this.saves.awaitReceipt, beforePublish);
    this.saves.acknowledge();
    return revision;
  }

  private reconcileCellReviews(workspace: StoredWorkspace, base: WorkspaceData, catalog: SupplierCatalog | null) {
    if (!workspace.data.reviewedOrderIds.length && !workspace.data.exportedOrderIds.length) return workspace;
    const orderProjection = (data: WorkspaceData) =>
      derive(attachSupplierCatalog(stateFromWorkspace({ ...workspace, data }), catalog)).projection.orders;
    const changed = changedOrderIds(orderProjection(base), orderProjection(workspace.data));
    if (!changed.size) return workspace;
    return { ...workspace, data: { ...workspace.data,
      reviewedOrderIds: workspace.data.reviewedOrderIds.filter(id => !changed.has(id)),
      exportedOrderIds: workspace.data.exportedOrderIds.filter(id => !changed.has(id)),
    } };
  }

  async load(reconcileReviews = true) {
    const snapshot = this.lastWorkRead
      ? await readUpdatedPayload(this.api, 'work', this.lastWorkRead)
      : await readPayload<WorkspacePayload>(this.api, 'work');
    this.lastWorkRead = snapshot;
    const value = snapshot.value;
    const stored = value && joinWorkspace(value);
    if (value && (!stored?.data || !Number.isSafeInteger(stored.revision) || !Array.isArray(value.files)))
      throw new Error('Не удалось прочитать сеанс закупки в AppBox.');
    const projected = stored && applyQuantityCells(stored.data, snapshot.records, value?.cellPhase ?? legacyCellPhase);
    this.cellKeys = projected?.keys ?? new Map();
    if (stored && projected?.ordersChanged && stored.data.exportedOrderIds.length) {
      // The raw snapshot still has the legacy export markers and their original quantities.
      const { exportedOrders } = stateFromWorkspace(stored);
      if (exportedOrders && exportedOrders !== stored.data.exportedOrders)
        projected.data = { ...projected.data, exportedOrders };
    }
    const workspace = stored && projected ? {
      ...stored,
      workspaceId: snapshot.document.id,
      appBoxQuantityRevision: projected.revision,
      data: this.view ? applyWorkspaceView(projected.data, this.view) : projected.data,
    } : null;
    const orderBase = projected?.ordersChanged ? stored?.data : undefined;
    return Object.assign(snapshot, {
      workspace: workspace && orderBase && reconcileReviews ? this.reconcileCellReviews(workspace, orderBase, this.catalog) : workspace,
      orderBase,
    });
  }

  private baseStore(document: DocSummary): WorkingDocumentStore | null {
    if (!document.workspaceBase) return null;
    if (!this.api.base) throw new Error('Обновите AppBox для работы с базой пространства.');
    return this.api.base;
  }

  private async readCatalog(store: WorkingDocumentStore) {
    const cached = this.lastCatalogRead;
    const snapshot = cached?.store === store
      ? await readUpdatedPayload(store, 'catalog', cached.snapshot)
      : await readPayload<CatalogPayload>(store, 'catalog');
    this.lastCatalogRead = { store, snapshot };
    return snapshot;
  }

  observeSaves() {
    const stops = [this.api, this.api.base].map(store => {
      const notify = this.saves.observeSdk();
      const stop = store?.watchSaveState?.(notify);
      return () => { stop?.(); notify({ saving: 0, unknown: 0 }); };
    });
    return () => stops.forEach(stop => stop());
  }

  private async saveCells(store: WorkingDocumentStore, updates: NonNullable<BatchInput['updates']>, checks: Dependency[]) {
    const operation = prepareWrite(store, { updates, checks });
    try {
      await confirmedSave(operation, this.saves.awaitReceipt);
    } catch (error) {
      if (!store.prepareBatch) throw error;
      // The SDK releases all participating leases after a definitive rejection.
      throw Object.assign(new Error(isWriteConflict(error)
        ? 'Исходные данные изменились. Откройте поле заново.'
        : error instanceof Error ? error.message : 'Откройте поле заново.', { cause: error }), { code: 'LEASE_LOST' });
    }
    this.saves.acknowledge();
  }

  private async waitForLease(acquire: () => Promise<FieldLease>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await acquire();
      } catch (error) {
        if (documentErrorCode(error) !== 'FIELD_BUSY' || attempt >= 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
  }

  async prepareSession(reuseCatalogForCellChanges = false) {
    const snapshot = await this.load(false);
    const header = payloadRevision(snapshot.records);
    const active = this.activeSession;
    if (reuseCatalogForCellChanges && active && snapshot.document.id === active.document.id &&
        snapshot.document.role === active.document.role &&
        snapshot.document.workspaceSessionRole === active.document.workspaceSessionRole &&
        header === this.activeSessionHeader) {
      let { workspace } = snapshot;
      if (workspace && snapshot.orderBase) workspace = this.reconcileCellReviews(workspace, snapshot.orderBase, active.catalog);
      if (workspace && !active.catalog && (active.sourceUnavailable || active.document.workspace)) {
        const { supplierAssignments: _hidden, ...data } = workspace.data;
        workspace = { ...workspace, data };
      }
      const session = { ...active, document: snapshot.document, workspace };
      return { session, activate: () => {
        this.savedWorkRevision = snapshot.document.revision;
        this.activeSession = session;
      } };
    }
    const base = this.baseStore(snapshot.document);
    const linked = base ? null : await this.readSource();
    const source = linked && { id: linked.id, revision: linked.revision };
    const sourceUnavailable = !base && !linked && Boolean(this.source || snapshot.value?.catalogSource);
    let { workspace } = snapshot;
    const sku = workspace?.data.minMax?.skus ?? [];
    const personalCatalog = !linked && !sourceUnavailable && !snapshot.document.workspace;
    const catalogStore = base ?? (personalCatalog ? this.api : null);
    const owned = catalogStore ? await this.readCatalog(catalogStore) : null;
    const catalogRevision = owned ? catalogPayloadRevision(owned) : null;
    const storedCatalog = owned && catalogWithAssignments(owned);
    const catalog = linked ? applySharedCatalog(null, parseSharedCatalog(linked.value), sku)
      : storedCatalog ? { ...storedCatalog, revision: catalogRevision ?? storedCatalog.revision }
        : personalCatalog ? snapshot.value?.catalog ?? null : null;
    if (workspace && snapshot.orderBase) workspace = this.reconcileCellReviews(workspace, snapshot.orderBase, catalog);
    if (!catalog && (sourceUnavailable || snapshot.document.workspace) && workspace) {
      const { supplierAssignments: _hidden, ...data } = workspace.data;
      workspace = { ...workspace, data };
    }
    const session = {
      document: snapshot.document, workspace, catalog, sourceUnavailable,
      catalogReadOnly: !owned || owned.document.role === 'view',
      workspaceCatalog: Boolean(base),
      catalogRevision,
      sourceConnected: source !== null,
    };
    return {
      session,
      activate: () => {
        this.activeSession = session;
        this.activeSessionHeader = header;
        this.catalog = catalog;
        this.workspaceCatalog = Boolean(base);
        this.catalogRole = owned?.document.role;
        this.documentRole = snapshot.document.role;
        this.workspaceSessionRole = snapshot.document.workspaceSessionRole;
        this.currentDocumentId = snapshot.document.id;
        this.savedHeader = header;
        this.savedWorkRevision = snapshot.document.revision;
        this.revokedSource = sourceUnavailable;
        this.source = source;
        this.personalCatalog = personalCatalog;
        this.ownedCatalog = catalogRevision !== null;
        this.savedCatalogHeader = catalogRevision;
        this.savedCatalogDocumentRevision = owned?.document.revision ?? 0;
      },
    };
  }

  async loadSession() {
    const prepared = await this.prepareSession();
    prepared.activate();
    return prepared.session;
  }

  private async readSource() {
    try {
      const source = await readSourcePayload<SharedSupplierCatalog>(this.api, catalogueAlias);
      if (!source.value) throw new Error('Общий справочник AppBox пуст. Обратитесь к администратору.');
      return source;
    } catch (error) {
      if (isUnavailable(error)) return null;
      throw error;
    }
  }

  async changeCatalog(change: CatalogChange, base: CatalogBase) {
    const work = await this.load();
    const workspaceStore = this.baseStore(work.document);
    const store = workspaceStore ?? this.api;
    if (!workspaceStore && (work.document.workspace || this.revokedSource || work.value?.catalogSource || await this.readSource()))
      throw new Error('Редактируйте справочник в исходном документе AppBox.');

    for (let attempt = 0; ; attempt++) {
      const snapshot = await this.readCatalog(store);
      if (snapshot.document.role === 'view') throw new Error('Справочник доступен только для просмотра.');
      const revision = catalogPayloadRevision(snapshot);
      const current = snapshot.value ? catalogWithAssignments(snapshot)
        : workspaceStore ? null : work.value?.catalog ?? null;
      const codes = change.kind === 'assign' ? ('skuCodes' in change.command ? change.command.skuCodes : [change.command.skuCode])
        : change.kind === 'save-product' && !change.isNew ? [change.product.code] : [];
      const rows = workspaceStore ? work.workspace?.data.minMax?.skus.filter(({ code }) => codes.includes(code)) ?? [] : [];
      const withReportProducts = (catalog: SupplierCatalog | null) => {
        if (!catalog || !rows.length) return catalog;
        const known = new Set(catalog.products.map(({ code }) => code));
        const missing = rows.filter(({ code }) => !known.has(code));
        return missing.length ? { ...catalog, products: [...catalog.products, ...missing] } : catalog;
      };
      const next = applyCatalogChange(change, { catalog: withReportProducts(current), catalogRevision: revision }, {
        ...base, catalog: withReportProducts(base.catalog),
      });
      let busyAssignmentIds = new Set<string>();
      try {
        const catalogRevision = next === current && revision !== null ? revision
          : await this.publishPayload('catalog', snapshot, {
            ...parseSharedCatalogShape(sharedCatalogFromLocal(next)),
            ...(store.changes && assignmentPublication(snapshot, next.assignments, change.kind === 'assign' ? codes : undefined)),
          } satisfies CatalogPayload, store, async () => {
            if (!store.changes) return;
            const latest = await this.readCatalog(store);
            if (catalogPayloadRevision(latest) !== revision) throw new WorkspaceConflictError();
            const events = await store.changes(latest.document.revision);
            busyAssignmentIds = new Set(events.busyFields.filter(field => field.collection === 'catalog' &&
              isAddressedRecord(field.recordId)).map(field => field.recordId));
            if (change.kind === 'assign' ? hasBusyAssignment(latest.records, busyAssignmentIds, codes) : busyAssignmentIds.size)
              throw new Error('Завершите правку связей товара перед обновлением справочника.');
            if (events.resync || events.changes.some(change => change.collection === 'catalog' && change.kind === 'update'))
              throw new WorkspaceConflictError();
          });
        if (catalogRevision !== revision)
          await reclaim(store, 'catalog', snapshot.records.filter(row => isAddressedRecord(row.id) && !busyAssignmentIds.has(row.id)));
        // A disjoint SKU save can commit between the busy-field check and the header update.
        const hasConcurrentAssignment = busyAssignmentIds.size > 0;
        const refreshed = hasConcurrentAssignment ? await this.readCatalog(store).then(latest => ({
          catalog: catalogWithAssignments(latest),
          revision: catalogPayloadRevision(latest),
          documentRevision: latest.document.revision,
        })).catch(() => null) : null;
        const saved = { ...(refreshed?.catalog ?? next), revision: refreshed?.revision ?? catalogRevision };
        // Keep the prior revision on a refresh failure so the next update check retries the read.
        this.savedCatalogHeader = refreshed?.revision ?? (hasConcurrentAssignment ? revision : catalogRevision);
        this.savedCatalogDocumentRevision = refreshed?.documentRevision ?? snapshot.document.revision;
        this.ownedCatalog = true;
        this.catalog = saved;
        return { catalog: saved, catalogRevision: saved.revision };
      } catch (error) {
        const busy = documentErrorCode(error) === 'FIELD_BUSY';
        if (!busy && !isWriteConflict(error) && !(error instanceof WorkspaceConflictError)) throw error;
        if (attempt >= 2)
          throw new WorkspaceConflictError('Справочник изменился одновременно с вашей правкой. Проверьте актуальные данные.');
        if (busy) await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
  }

  canEditAssignments(): boolean {
    const store = this.workspaceCatalog ? this.api.base : this.personalCatalog ? this.api : undefined;
    return Boolean(store?.beginEdit && store.changes);
  }

  async beginCatalogAssignment(skuCode: string, onLost: (error: Error) => void): Promise<AssignmentEdit> {
    const work = await this.load();
    const store = this.baseStore(work.document) ?? (this.personalCatalog ? this.api : undefined);
    if (!store?.beginEdit || !store.changes) throw new Error('Для редактирования общего справочника обновите AppBox.');
    const initial = await this.readCatalog(store);
    const header = initial.records.find(row => row.id === payloadHeaderId);
    if (!header || !initial.value || initial.document.role === 'view') throw new Error('Справочник доступен только для просмотра.');
    // Publishing holds the same header lease while checking which assignment fields are busy.
    let openingLost = false;
    const publication = await this.waitForLease(() => beginPayloadEdit(store, 'catalog', header, () => { openingLost = true; }))
      .catch((error: unknown) => {
        if (documentErrorCode(error) !== 'FIELD_BUSY') throw error;
        throw Object.assign(new Error('Справочник сохраняется. Повторите открытие связей товара.'), { code: 'CATALOG_PUBLISHING' });
      });
    const edit = await beginAssignmentEdit(store, skuCode, onLost)
      .finally(() => publication.cancel().catch(() => undefined));
    if (openingLost) {
      await edit.cancel().catch(() => undefined);
      throw new WorkspaceConflictError('Справочник обновился. Откройте связи товара снова.');
    }
    const opened = await this.readCatalog(store).then(snapshot => ({ snapshot, catalog: catalogWithAssignments(snapshot) }))
      .catch(async (error: unknown) => {
        await edit.cancel().catch(() => undefined);
        throw error;
      });
    const openedCatalog = opened.catalog;
    if (!openedCatalog || opened.snapshot.document.role === 'view') {
      await edit.cancel().catch(() => undefined);
      throw new Error('Справочник доступен только для просмотра.');
    }
    return {
      assignment: openedCatalog.assignments.find(item => item.skuCode === skuCode),
      suppliers: openedCatalog.suppliers ?? [],
      cancel: () => edit.cancel(),
      save: command => this.saves.run(async () => {
        const codes = 'skuCodes' in command ? command.skuCodes : [command.skuCode];
        if (codes.length !== 1 || codes[0] !== skuCode) throw new Error('Захват относится к другому товару.');
        const row = (await store.read({ collection: 'catalog', limit: 1 })).records[0];
        if (!row || row.id !== payloadHeaderId) throw new Error('Справочник недоступен.');
        let guardLost = false;
        const guard = await this.waitForLease(() => beginPayloadEdit(store, 'catalog', row, () => { guardLost = true; }));
        try {
          const latest = await this.readCatalog(store);
          const catalog = catalogWithAssignments(latest);
          const revision = catalogPayloadRevision(latest);
          if (!catalog || revision === null)
            throw Object.assign(new Error('Справочник обновился. Откройте связи товара снова.'), { code: 'RECORD_CHANGED' });
          const phase = latest.value?.assignmentPhase ?? legacyAssignmentPhase;
          const product = catalog.products.find(item => item.code === skuCode) ?? work.workspace?.data.minMax?.skus.find(item => item.code === skuCode);
          if (!product) throw new Error('Товар больше не доступен в справочнике.');
          const target = catalog.products.includes(product) ? catalog : { ...catalog, products: [...catalog.products, product] };
          const base = { catalog: target, catalogRevision: revision };
          const next = applyCatalogChange({ kind: 'assign', command }, base, {
            catalog: openedCatalog, catalogRevision: catalogPayloadRevision(opened.snapshot),
          });
          parseSharedCatalogShape(sharedCatalogFromLocal(next));
          const { code, name, article } = product;
          const unit = 'unit' in product ? product.unit : undefined;
          if (guardLost) throw new Error('Сохранение прервалось. Повторите действие.');
          const value = assignmentPayload(skuCode, phase,
            next.assignments.find(item => item.skuCode === skuCode), { code, name, article, ...(unit && { unit }) });
          // Renew the catalog version in the same commit, including the first assignment for a SKU.
          const updates = [{ edit, value }];
          if (store.prepareBatch) updates.push({ edit: guard, value: guard.record.values.payload });
          await this.saveCells(store, updates, []);
        } finally {
          await guard.cancel().catch(() => undefined);
        }
      }),
    };
  }

  private async catalogChanged(): Promise<boolean> {
    try {
      const page = await this.api.source(catalogueAlias);
      return page.id !== this.source?.id || page.revision !== this.source.revision;
    } catch (error) {
      if (isUnavailable(error)) return this.source !== null;
      throw error;
    }
  }

  async checkCatalog(): Promise<Dependency[]> {
    if (this.workspaceCatalog || (this.personalCatalog && this.ownedCatalog)) {
      const snapshot = await this.readCatalog(this.workspaceCatalog ? this.api.base! : this.api);
      if (catalogPayloadRevision(snapshot) !== this.savedCatalogHeader)
        throw new WorkspaceConflictError('Общий справочник изменился. Сверьте текущие данные.');
      const header = snapshot.records.find(row => row.id === payloadHeaderId);
      return header && this.api.prepareBatch ? [{ ...reference('catalog', header), ...(this.workspaceCatalog && { scope: 'base' as const }) }] : [];
    }
    if (this.revokedSource)
      throw new Error('Общий справочник недоступен. Проверьте подключение в AppBox.');
    if (await this.catalogChanged())
      throw new Error('Общий справочник изменился. Обновите данные и повторите действие.');
    return [];
  }

  async hasUpdate(checkSource = true): Promise<boolean> {
    const head = await this.api.read({ collection: 'work', limit: 1 });
    if ((this.api.beginEdit && head.document.revision !== this.savedWorkRevision) ||
        payloadRevision(head.records) !== this.savedHeader ||
        head.document.role !== this.documentRole ||
        head.document.workspaceSessionRole !== this.workspaceSessionRole) return true;
    if (!checkSource) return false;
    const base = this.baseStore(head.document);
    if (base) {
      const catalog = await this.readCatalog(base);
      const changed = catalogPayloadRevision(catalog) !== this.savedCatalogHeader || catalog.document.role !== this.catalogRole;
      if (!changed) this.savedCatalogDocumentRevision = catalog.document.revision;
      return changed;
    }
    if (await this.catalogChanged()) return true;
    if (!this.personalCatalog) return false;
    const catalog = await this.readCatalog(this.api);
    return catalogPayloadRevision(catalog) !== this.savedCatalogHeader;
  }

  async checkOrderExport(orders: readonly Order[], revision: number) {
    const keys = new Set([quantityKey({ kind: 'order-minimum' })]);
    for (const { branch, lines } of orders) {
      for (const { skuCode } of lines) keys.add(quantityKey({ kind: 'order', branch, skuCode }));
    }
    return this.checkOpenCells(revision, keys);
  }

  private async checkOpenCells(revision: number, exportKeys: Set<string> | 'transfer-calculation') {
    if (!this.api.changes) return [];
    const event = await this.api.changes(revision);
    if (event.resync || event.revision !== revision || this.lastWorkRead?.document.revision !== revision)
      throw new WorkspaceConflictError();
    const independent: Dependency[] = [];
    for (const field of event.busyFields) {
      if (field.collection !== 'work' || !isAddressedRecord(field.recordId)) continue;
      const row = this.lastWorkRead?.records.find(item => item.id === field.recordId);
      if (!row) throw new WorkspaceConflictError();
      if (exportKeys === 'transfer-calculation') {
        const { kind } = readQuantityCell(row).address;
        if (kind !== 'order' && kind !== 'order-minimum')
          throw new WorkspaceConflictError('Коллега редактирует перемещения. Повторите расчёт после завершения правки.');
      } else if (exportKeys.has(this.cellKeys.get(row.id) ?? ''))
        throw new WorkspaceConflictError('Коллега редактирует заказ. Дождитесь окончания правки и повторите выгрузку.');
      // The header prevents new editors. An existing editor may still commit
      // before our batch, so include its revision without requiring a free cell.
      independent.push(reference('work', row));
    }
    return independent;
  }

  quantityBusy = (address: QuantityAddress): boolean => {
    const key = quantityKey(address);
    return [...this.busyCells].some(id => this.cellKeys.get(id) === key);
  };

  watchQuantities(onBusy: () => void, onChange: (scope: 'catalog' | 'work') => void,
    onError: () => void, needsRefresh: () => boolean) {
    const catalog = (this.workspaceCatalog ? this.api.base : undefined)?.watchChanges?.({
      refreshOnSave: true,
      onError,
      revision: () => this.savedCatalogDocumentRevision,
      onChange: event => {
        if (event.role !== this.catalogRole || event.resync || event.changes.some(change => change.collection === 'catalog'))
          onChange('catalog');
      },
    });
    const work = this.api.watchChanges?.({
      refreshOnSave: true,
      onError,
      revision: () => this.savedWorkRevision ?? 0,
      onChange: (event) => {
        const busy = new Set(event.busyFields.filter(field => field.collection === 'work' &&
          field.field === 'payload' && isAddressedRecord(field.recordId)).map(field => field.recordId));
        if (busy.size !== this.busyCells.size || [...busy].some(id => !this.busyCells.has(id))) {
          this.busyCells = busy;
          onBusy();
        }
        if (event.resync || event.revision !== this.savedWorkRevision || event.role !== this.documentRole) onChange('work');
        else if (needsRefresh()) onChange('catalog');
      },
    });
    return { fullCoverage: Boolean(this.api.watchSaveState && work && catalog), watchingWork: Boolean(work), stop() { work?.stop(); catalog?.stop(); } };
  }

  private async checkQuantityBoundary(previous: Awaited<ReturnType<OrdersDocument['load']>>) {
    if (!this.api.changes) return;
    const addressedChange = (event: Awaited<ReturnType<NonNullable<WorkingDocumentStore['changes']>>>) =>
      event.changes.some(change => change.collection === 'work' && change.recordId !== undefined &&
        isAddressedRecord(change.recordId) && change.kind !== 'insert');
    const assertNoActiveEdits = (event: Awaited<ReturnType<NonNullable<WorkingDocumentStore['changes']>>>) => {
      if (event.busyFields.some(field => field.collection === 'work' && isAddressedRecord(field.recordId)))
        throw new Error('Завершите правку количества перед изменением сеанса.');
    };
    const recent = await this.api.changes(previous.document.revision);
    assertNoActiveEdits(recent);
    if (!recent.resync && !addressedChange(recent)) return;
    const latest = await this.load(false);
    if (latest.document.id !== previous.document.id ||
      latest.workspace?.appBoxQuantityRevision !== previous.workspace?.appBoxQuantityRevision) throw new WorkspaceConflictError();
    const event = await this.api.changes(latest.document.revision);
    assertNoActiveEdits(event);
    if (event.resync || addressedChange(event)) throw new WorkspaceConflictError();
  }

  private quantityValue(workspace: StoredWorkspace, address: QuantityAddress, base = workspace.data) {
    const stored = stateFromWorkspace(workspace);
    assertTransferPostingAvailable(stored.rebalance);
    if (address.kind === 'transfer') {
      const state = { ...stored, catalog: this.catalog };
      const proposal = state.rebalance.proposal;
      const line = proposal?.runId === address.runId && proposal.transfers.find(item => item.sourceLineId === address.sourceLineId);
      if (!line) throw new Error('Перемещение изменилось. Откройте свежий расчёт.');
      return { value: line.qty, stock: { kind: 'transfer-stock' as const, skuCode: line.skuCode, fromBranchId: line.fromBranchId }, encode: (qty: number) => {
        const patch = prepareTransferQuantityEdit(state, address.sourceLineId, qty);
        const changed = patch.rebalance?.proposal?.transfers.find(item => item.sourceLineId === address.sourceLineId) ?? line;
        return { qty: changed.qty, ...(changed.originalQty === undefined ? {} : { originalQty: changed.originalQty }) };
      } };
    }
    const state = attachSupplierCatalog(stored, this.catalog);
    const reviewMask = (patch: Partial<WorkspaceData>) => {
      const changed = state.reviewedOrderIds.length || state.exportedOrderIds.length
        ? changedOrderIds(derive(state).projection.orders, derive({ ...state, ...patch }).projection.orders) : new Set<string>();
      return encodeReviewMask(base, state, changed);
    };
    if (address.kind === 'order-minimum') {
      if (ordersNeedRecalculation(state.rebalance)) throw new Error('Сначала пересчитайте заказы.');
      return { value: state.settings.minimumOrderAmount, encode: (qty: number) => ({
        qty, reviewMask: reviewMask({ settings: { ...state.settings, minimumOrderAmount: qty } }),
      }) };
    }
    if (address.kind === 'transfer-minimum') {
      return { value: getTransferAmountFilter(state.rebalance.config).threshold, encode: (qty: number) => ({ qty }) };
    }
    if (address.kind === 'transfer-condition') {
      return { value: state.rebalance.config.receiverPct, encode: (qty: number) => {
        const condition = { field: 'receiverPct', value: qty } as const;
        if (!isTransferConditionChange(condition)) throw new Error('Введите цель от 0 до 100%.');
        return { condition };
      } };
    }
    if (address.kind === 'order') {
      if (ordersNeedRecalculation(state.rebalance)) throw new Error('Сначала пересчитайте заказы.');
      const order = derive(state).projection.orders.find(candidate => candidate.branch === address.branch &&
        candidate.lines.some(line => line.skuCode === address.skuCode));
      const line = order?.lines.find(candidate => candidate.skuCode === address.skuCode);
      if (address.orderId !== undefined && order?.id !== address.orderId)
        throw Object.assign(new Error('Поставщик изменился или товар выбыл из заказа. Правка отменена.'), { code: 'RECORD_CHANGED' });
      if (!line || !order || line.excluded) throw new Error('Количество этой строки больше недоступно для редактирования.');
      return { value: line.orderQty, orderId: order.id, encode: (qty: number) => ({
        qty: qty === line.calculatedQty ? null : qty, orderId: order.id,
        reviewMask: reviewMask(applyOrderQtyChange({ ...state, order, skuCode: line.skuCode, qty })),
      }) };
    }
    throw new Error('Вид поля не поддерживается.');
  }

  private acquireStock(stock: TransferStockAddress, onLost: (error: Error) => void) {
    return this.waitForLease(() => beginQuantityEdit(this.api, stock, onLost, this.lastWorkRead?.records)).catch((error: unknown) => {
      if (documentErrorCode(error) !== 'FIELD_BUSY') throw error;
      throw new Error('Сохраняется другое перемещение с тем же запасом. Повторите действие.');
    });
  }

  private acquireWorkHeader(row: WorkingRecord, onLost: () => void) {
    return this.waitForLease(() => beginPayloadEdit(this.api, 'work', row, onLost)).catch((error: unknown) => {
      if (documentErrorCode(error) !== 'FIELD_BUSY') throw error;
      throw Object.assign(new Error('Сеанс сохраняется. Повторите открытие поля.'), { code: 'SESSION_PUBLISHING' });
    });
  }

  async changeTransferCondition(change: TransferConditionChange) {
    if (!isTransferConditionChange(change)) throw new Error('Недопустимое условие перемещения.');
    if (!this.api.beginEdit || !this.api.changes) throw new Error('Для редактирования общей базы обновите AppBox.');
    const previous = this.conditionSaves.get(change.field) ?? Promise.resolve();
    const saving = this.saves.run(() => previous.catch(() => undefined).then(async () => {
      const opened = this.lastWorkRead ?? await this.load(false);
      const row = opened.records.find(item => item.id === payloadHeaderId);
      if (!row) throw new Error('Сеанс доступен только для просмотра.');
      const address = { kind: 'transfer-condition' as const, field: change.field };
      let headerLost = false;
      let edit: FieldLease | undefined;
      try {
        const header = await this.acquireWorkHeader(row, () => { headerLost = true; });
        let phase: string;
        let source: WorkingRecord;
        try {
          edit = await beginQuantityEdit(this.api, address, () => {}, opened.records);
          const latest = await this.load(false);
          if (latest.document.role === 'view' || latest.document.workspaceSessionRole === 'view')
            throw new Error('Сеанс доступен только для просмотра.');
          if (headerLost || !latest.workspace || latest.document.id !== opened.document.id) throw new WorkspaceConflictError();
          assertTransferPostingAvailable(latest.workspace.data.rebalance);
          phase = latest.value?.cellPhase ?? legacyCellPhase;
          source = latest.records.find(item => item.id === payloadHeaderId)!;
        } finally {
          await header.cancel().catch(() => undefined);
        }
        await this.saveCells(this.api, [{ edit, value: transferConditionPayload(address, phase, change) }],
          [reference('work', source)]);
      } finally {
        await edit?.cancel().catch(() => undefined);
      }
    }));
    this.conditionSaves.set(change.field, saving);
    try {
      await saving;
    } finally {
      if (this.conditionSaves.get(change.field) === saving) this.conditionSaves.delete(change.field);
    }
  }

  async beginQuantity(address: QuantityAddress, onLost: (error: Error) => void): Promise<QuantityEdit> {
    if (!this.api.beginEdit || !this.api.changes) throw new Error('Для редактирования общей базы обновите AppBox.');
    const reconcileReviews = address.kind === 'order' || address.kind === 'order-minimum';
    const opened = this.lastWorkRead ?? await this.load(false);
    const row = opened.records.find(item => item.id === payloadHeaderId);
    if (!row) throw new Error('Сеанс доступен только для просмотра.');

    // Opening a cell and publishing a new session snapshot use the same brief
    // lease. Once the cell is open, it protects the draft through confirmation.
    let headerLost = false;
    let publication: FieldLease | undefined;
    let edit: FieldLease | undefined;
    try {
      publication = await this.acquireWorkHeader(row, () => { headerLost = true; });
      // AppBox still locks the physical branch/SKU cell shared by all catalog versions.
      const cell = address.kind === 'order'
        ? { kind: 'order' as const, branch: address.branch, skuCode: address.skuCode } : address;
      edit = await beginQuantityEdit(this.api, cell, onLost, opened.records);
      // The row lease now protects this edit from snapshot publication. Let
      // colleagues acquire other rows while we read the current value.
      if (headerLost) throw new WorkspaceConflictError();
      await publication.cancel().catch(() => undefined);
      publication = undefined;
      const latest = await this.load(reconcileReviews);
      if (latest.document.role === 'view' || latest.document.workspaceSessionRole === 'view')
        throw new Error('Сеанс доступен только для просмотра.');
      if (headerLost || !latest.workspace || latest.document.id !== opened.document.id)
        throw new WorkspaceConflictError();
      const { value, stock, orderId } = this.quantityValue(latest.workspace, address);
      const target = address.kind === 'order' && orderId !== undefined ? { ...address, orderId } : address;
      const cellEdit = edit;
      return {
        value,
        cancel: () => cellEdit.cancel(),
        save: (qty) => this.saves.run(async () => {
          if (!Number.isFinite(qty) || qty < 0) throw new Error('Введите неотрицательное количество.');
          if (qty === value) {
            await cellEdit.cancel();
            return value;
          }
          const reserved = stock && await this.acquireStock(stock, () => {});
          let stockSaved = false;
          try {
            const current = await this.load(reconcileReviews);
            if (!current.workspace || current.document.id !== latest.document.id ||
              current.workspace.snapshotId !== latest.workspace?.snapshotId)
              throw Object.assign(new Error('Сеанс обновился. Откройте поле снова.'), { code: 'RECORD_CHANGED' });
            const checks: Dependency[] = [reference('work', current.records.find(item => item.id === payloadHeaderId)!)];
            if (reconcileReviews) checks.push(...await this.checkCatalog());
            // An independent export can fold the cells while this lease stays
            // open. Encode against the current header, checked by the same batch.
            const phase = current.value?.cellPhase ?? legacyCellPhase;
            const base = current.value && joinWorkspace(current.value).data;
            const quantity = this.quantityValue(current.workspace, target, base ?? current.workspace.data);
            if (quantity.value !== value)
              throw Object.assign(new Error('Количество изменилось. Откройте поле снова.'), { code: 'RECORD_CHANGED' });
            if (address.kind === 'transfer' && reserved && quantity.stock) {
              // The previous editor may have committed against the donor just
              // after the line lease expired and was granted to this editor.
              if (quantityKey(stock!) !== quantityKey(quantity.stock))
                throw Object.assign(new Error('Количество изменилось. Откройте поле снова.'), { code: 'RECORD_CHANGED' });
              const encoded = quantity.encode(qty);
              await this.saveCells(this.api, [
                { edit: cellEdit, value: quantityPayload(cell, phase, encoded) },
                { edit: reserved, value: stockPayload(reserved.record, phase, address.sourceLineId, encoded) },
              ], checks);
              stockSaved = true;
            } else {
              await this.saveCells(this.api, [{ edit: cellEdit, value: quantityPayload(cell, phase, quantity.encode(qty)) }], checks);
            }
            return qty;
          } finally {
            if (reserved && !stockSaved) await reserved.cancel().catch(() => undefined);
          }
        }),
      };
    } catch (error) {
      await edit?.cancel().catch(() => undefined);
      throw error;
    } finally {
      await publication?.cancel().catch(() => undefined);
    }
  }

  setView(view: WorkspaceView) {
    this.view = view;
  }

  async loadFile(id: string): Promise<WorkspaceFile | null> {
    const { value } = await this.load();
    const file = value?.files.find(({ fileId }) => fileId === id);
    return file ? decodeFile(file) : null;
  }

  async save(
    workspace: StoredWorkspace, expected: number, files: WorkspaceFile[], catalog?: SupplierCatalog, metadata?: WorkspaceSaveOptions['sharedMetadata'],
  ) {
    const snapshot = await this.load(false);
    if (workspace.workspaceId !== snapshot.document.id ||
        (snapshot.workspace?.revision ?? -1) !== expected || workspace.revision !== expected + 1 ||
        (snapshot.workspace?.appBoxQuantityRevision ?? 0) !== (workspace.appBoxQuantityRevision ?? 0))
      throw new WorkspaceConflictError();
    if (snapshot.workspace && activeTransferPosting(snapshot.workspace.data.rebalance)?.kind === 'invoiceHistory')
      assertTransferPostingAvailable(snapshot.workspace.data.rebalance);
    const previous = snapshot.value;
    if (typeof metadata === 'string' && previous?.workspace?.schemaVersion === 1) {
      // The selected rows and posting lease are independent of addressed
      // quantities. Keep the saved snapshot and the cell generation intact.
      const saved = previous.workspace;
      const isPosting = metadata === 'transfer-posting';
      const posting = workspace.data.rebalance.transferPosting;
      const rebalance = isPosting
        ? { ...saved.data.rebalance, transferPosting: undefined }
        : { ...saved.data.rebalance, selectedLineIds: workspace.data.rebalance.selectedLineIds };
      const workflow = isPosting
        ? { ...previous.transferWorkflow, transferPosting: posting }
        : previous.transferWorkflow;
      try {
        this.savedHeader = await this.publishPayload('work', snapshot, {
          ...previous,
          workspace: { ...saved, revision: workspace.revision, updatedAt: workspace.updatedAt,
            data: { ...saved.data, rebalance } },
          ...(workflow && { transferWorkflow: workflow }),
        }, this.api, isPosting && posting ? () => this.checkQuantityBoundary(snapshot) : undefined);
        if (this.activeSessionHeader === payloadRevision(snapshot.records)) this.activeSessionHeader = this.savedHeader;
      } catch (error) {
        if (isWriteConflict(error)) throw new WorkspaceConflictError();
        throw error;
      }
      return;
    }
    const checks = await this.checkCatalog();
    if (catalog && this.source)
      throw new Error('Редактируйте подключённый справочник в его исходном документе AppBox.');

    const retainedIds = new Set(Object.values(workspace.data.rawImports).map((file) => file?.fileId));
    const previousFiles = previous?.files ?? [];
    let outgoing = previousFiles;
    if (files.length || previousFiles.some(({ fileId }) => !retainedIds.has(fileId))) {
      const byId = new Map(previousFiles.filter(({ fileId }) => retainedIds.has(fileId))
        .map((file) => [file.fileId, file]));
      for (const file of files) byId.set(file.fileId, encodeFile(file));
      outgoing = [...byId.values()];
    }
    try {
      this.savedHeader = await this.publishPayload('work', snapshot, {
        ...storedWorkspace(workspace),
        ...(snapshot.value ? { cellPhase: crypto.randomUUID() } : {}),
        files: outgoing,
        catalog: this.workspaceCatalog || this.ownedCatalog ? null : catalog ?? snapshot.value?.catalog ?? null,
        catalogSource: this.source?.id ?? null,
      } satisfies WorkspacePayload, this.api, async () => {
        if (typeof metadata === 'object') {
          const latest = await this.load(false);
          if (!latest.workspace || latest.workspace.appBoxQuantityRevision !== snapshot.workspace?.appBoxQuantityRevision)
            throw new WorkspaceConflictError();
          const independent = 'orderExport' in metadata
            ? await this.checkOrderExport(metadata.orderExport, latest.document.revision)
            : await this.checkOpenCells(latest.document.revision, 'transfer-calculation');
          checks.push(...independent);
        } else await this.checkQuantityBoundary(snapshot);
        return { checks };
      });
      await reclaim(this.api, 'work', foldedQuantityRecords(snapshot.records));
    } catch (error) {
      if (isWriteConflict(error)) throw new WorkspaceConflictError();
      throw error;
    }
    this.view = workspaceView(workspace.data);
    if (!this.workspaceCatalog && !this.source && !this.ownedCatalog) this.catalog = catalog ?? snapshot.value?.catalog ?? null;
  }

  async openReport(workspace: StoredWorkspace, files: WorkspaceFile[]) {
    const { minMax, minMaxIssues, minMaxFileName } = workspace.data;
    if (!minMax) throw new Error('Загрузите отчёт Мин–Макс.');
    const intakeKey = await minMaxReportKey(minMax, minMaxIssues);
    if (this.workspaceCatalog) {
      const existing = await this.findReport(intakeKey);
      if (existing) return existing;
    }
    await this.checkCatalog();
    const records = await seedPayload('work', {
      workspace: localViewFree(workspace),
      files: files.map(encodeFile),
      catalog: null,
      catalogSource: this.source?.id ?? null,
    } satisfies WorkspacePayload);
    const title = 'Закупки · ' + (minMaxFileName ?? 'MIN/MAX').slice(0, 110);
    const result = await this.api.openOrCreate({
      title, commandId: crypto.randomUUID(), intakeKey, initialData: { formatVersion: 1, records },
    });
    return result.document.id;
  }

  private async findReport(key: string) {
    const { readSession } = this.api;
    const items = readSession ? await this.listSessions() : null;
    if (!items || !readSession)
      throw new Error('Обновите AppBox для проверки ранее сохранённых сеансов.');
    for (const { id } of items) {
      if (!this.reportKeys.has(id)) {
        try {
          const { value } = await readPayload<Pick<WorkspacePayload, 'workspace'>>({
            read: (query) => readSession.call(this.api, { ...query, documentId: id }),
          }, 'work', ['workspace']);
          const data = value?.workspace?.data;
          if (value && !data) throw new PayloadCorruptionError();
          this.reportKeys.set(id, data?.minMax ? await minMaxReportKey(data.minMax, data.minMaxIssues ?? []) : null);
        } catch (error) {
          if (id === this.currentDocumentId || !(error instanceof PayloadCorruptionError)) throw error;
          // Leave unreadable archives uncached. openOrCreate also checks the intake key.
          continue;
        }
      }
      if (this.reportKeys.get(id) === key) return id === this.currentDocumentId ? id : (await this.openSession(id)).documentId;
    }
  }

  async loadInvoiceHistory() {
    return (await this.invoiceSnapshot(this.api)).records;
  }

  async inspectInvoiceHistoryForExport() {
    const { document, records } = await this.invoiceSnapshot(this.api);
    return {
      records,
      isCurrent: async () => {
        // The document revision covers both the work and invoice collections.
        const head = await this.api.read({ collection: 'invoices', limit: 1 });
        return head.document.id === document.id && head.document.revision === document.revision;
      },
    };
  }

  async listSessions(signal?: AbortSignal): Promise<WorkingSession[] | null> {
    const { listSessions, openSession } = this.api;
    if (!listSessions || !openSession) return null;

    const sessions = new Map<string, WorkingSession>();
    const seenCursors = new Set<string>();
    let after: string | undefined;
    do {
      signal?.throwIfAborted();
      const page = await listSessions.call(this.api, { ...(after ? { after } : {}), limit: 50 });
      signal?.throwIfAborted();
      for (const item of page.items) {
        if (!sessions.has(item.id)) sessions.set(item.id, item);
      }
      after = page.next ?? undefined;
      if (after) {
        if (seenCursors.has(after)) throw new Error('Не удалось дочитать список сеансов AppBox.');
        seenCursors.add(after);
      }
    } while (after);
    return [...sessions.values()];
  }

  private async invoiceSnapshot(
    api: Pick<WorkingDocumentStore, 'read'>, signal?: AbortSignal,
    initialHead?: Awaited<ReturnType<WorkingDocumentStore['read']>>,
  ) {
    const read = async (query: Parameters<WorkingDocumentStore['read']>[0]) => {
      signal?.throwIfAborted();
      const page = await api.read(query);
      signal?.throwIfAborted();
      return page;
    };
    const head = initialHead ?? await read({ collection: 'invoices', limit: 1 });
    const revision = payloadRevision(head.records);
    const cached = this.invoiceSnapshots.get(head.document.id);
    if (cached?.revision === revision) return { document: head.document, records: cached.records };
    if (revision === null && head.records[0]?.id !== payloadHeaderId) {
      this.invoiceSnapshots.set(head.document.id, { revision, records: [] });
      return { document: head.document, records: [] };
    }
    const snapshot = await readPayload<unknown>({ read }, 'invoices');
    const records = invoiceRecords(snapshot.value);
    this.invoiceSnapshots.set(snapshot.document.id, { revision: payloadRevision(snapshot.records), records });
    return { document: snapshot.document, records };
  }

  async loadInvoiceHistoryOverview(signal?: AbortSignal, refreshArchives = false): Promise<InvoiceHistoryOverview> {
    signal?.throwIfAborted();
    const head = await this.api.read({ collection: 'invoices', limit: 1 });
    signal?.throwIfAborted();
    const { document } = head;
    const workspace = document.workspace;
    if (!workspace) return { records: (await this.invoiceSnapshot(this.api, signal, head)).records };

    const unreadableSessions: string[] = [];
    const current = await this.invoiceSnapshot(this.api, signal, head).catch(() => {
      signal?.throwIfAborted();
      unreadableSessions.push(document.title);
      return null;
    });
    const records = current?.records ?? [];
    const context = { name: workspace.name, currentDocumentId: document.id };
    const { readSession } = this.api;
    const items = readSession ? await this.listSessions(signal) : null;
    const warnings = () => unreadableSessions.length ? { unreadableSessions } : {};
    if (!items || !readSession)
      return { records, currentRecords: records, workspace: { ...context, sessions: null, ...warnings() } };

    const sessions = new Map(items.map(({ id, title }) => [id, title]));
    const copies = new Map<string, { record: InvoiceHistoryRecord; documentId: string }>();
    const collect = (documentId: string, invoices: InvoiceHistoryRecord[]) => {
      for (const record of invoices) {
        const existing = copies.get(record.id);
        if (!existing || documentId === record.sourceId ||
            (existing.documentId !== record.sourceId && record.revisions.length > existing.record.revisions.length))
          copies.set(record.id, { record, documentId });
      }
    };
    collect(document.id, records);
    const base = this.baseStore(document);
    if (base && document.workspaceBase !== 'root') {
      const root = await this.invoiceSnapshot(base, signal).catch(() => {
        signal?.throwIfAborted();
        unreadableSessions.push('База пространства');
        return null;
      });
      if (root) collect(root.document.id, root.records);
    }
    const archives = items.filter(({ id }) => id !== document.id);
    for (const id of this.archiveInvoices.keys()) {
      if (!sessions.has(id)) this.archiveInvoices.delete(id);
    }
    for (let offset = 0; offset < archives.length; offset += archiveReadBatch) {
      const batch = await Promise.all(archives.slice(offset, offset + archiveReadBatch).map(async ({ id, title, updatedAt }) => {
        const cached = this.archiveInvoices.get(id);
        if (!refreshArchives && cached?.updatedAt === updatedAt && Date.now() - cached.readAt < archiveCacheMs)
          return { snapshot: cached, title };
        try {
          const result = await this.invoiceSnapshot({
            read: (query) => readSession.call(this.api, { ...query, documentId: id }),
          }, signal);
          const snapshot = { documentId: result.document.id, records: result.records };
          this.archiveInvoices.set(id, { ...snapshot, updatedAt, readAt: Date.now() });
          return { snapshot, title };
        } catch {
          signal?.throwIfAborted();
          this.archiveInvoices.delete(id);
          return { snapshot: null, title };
        }
      }));
      for (const { snapshot, title } of batch) {
        if (snapshot) collect(snapshot.documentId, snapshot.records);
        else unreadableSessions.push(title);
      }
    }
    return {
      records: [...copies.values()].map(({ record }) => record), currentRecords: records,
      workspace: { ...context, sessions, ...warnings() },
    };
  }

  async openSession(documentId: string) {
    if (!this.api.openSession) throw new Error('Открытие сеанса доступно после обновления AppBox.');
    return this.api.openSession({ documentId });
  }

  async changeInvoiceHistory<T>(
    change: (records: InvoiceHistoryRecord[]) => { records: InvoiceHistoryRecord[]; result: T },
    expected?: ActiveWorkspace,
  ): Promise<T> {
    return this.saves.run(async () => {
      const snapshot = await readPayload<unknown>(this.api, 'invoices');
      assertInvoiceWriteRole(snapshot.document);
      const previous = invoiceRecords(snapshot.value);
      const { records, result } = change(previous);
      if (records === previous) return result;

      const work = await this.load();
      assertInvoiceWriteRole(work.document);
      if (expected && (work.workspace?.workspaceId !== expected.workspaceId || work.workspace.revision !== expected.revision ||
        (work.workspace.appBoxQuantityRevision ?? 0) !== (expected.appBoxQuantityRevision ?? 0)))
        throw new WorkspaceConflictError(staleInvoiceSource);
      if (work.workspace) assertTransferPostingAvailable(work.workspace.data.rebalance);
      const header = work.records.find(row => row.id === payloadHeaderId);
      let guard: FieldLease | undefined;
      try {
        await this.publishPayload('invoices', snapshot, records, this.api, async () => {
          const checks = expected ? await this.checkCatalog() : [];
          if (!header) {
            if ((await this.load()).workspace) throw new WorkspaceConflictError(staleInvoiceSource);
            return { checks };
          }
          guard ??= await this.acquireWorkHeader(header, () => {});
          if (guard.record.revision !== header.revision) throw new WorkspaceConflictError(staleInvoiceSource);
          await this.checkQuantityBoundary(work);
          // The server consumes the work lease with the invoice header. Keeping
          // its payload intact leaves the business revision and quantities alone.
          return { checks, updates: [{ edit: guard, value: header.values.payload }] };
        });
      } catch (error) {
        if (isWriteConflict(error) || documentErrorCode(error) === 'LEASE_LOST')
          throw new WorkspaceConflictError(staleInvoiceSource);
        throw error;
      } finally {
        await guard?.cancel().catch(() => undefined);
      }
      return result;
    });
  }
}

let current: { api: WorkingDocumentBridge; document: OrdersDocument } | undefined;

export function ordersDocument(): OrdersDocument | null {
  const api = typeof window === 'undefined' ? undefined
    : (window as Window & { AppBoxWorkingDocument?: WorkingDocumentBridge }).AppBoxWorkingDocument;
  if (!api) return null;
  if (current?.api !== api) current = { api, document: new OrdersDocument(api) };
  return current.document;
}
