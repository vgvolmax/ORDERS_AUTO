import {
  derive,
  reconcileOrderQtyEdits,
  reusePurchasingProjection,
} from './selectors';
import { changedOrderIds } from '../domain/rebalanceWorkflow';
import { seedSupplierAssignments } from '../domain/supplierAssignments';
import type { AppState, StatePatch, WorkspaceRebaseCheck } from './appStore';
import {
  applyWorkspaceView,
  rebalanceViewKeys,
  workspaceView,
  WorkspaceConflictError,
  type StoredWorkspace,
  type WorkspaceFile,
  type WorkspaceView,
  type WorkspaceData,
} from '../domain/workspace';
import type { WorkspaceSaveOptions } from '../persistence/workspaces';
import { createInitialState, reconcileRegistry } from './initialState';
import { attachSupplierCatalog, prepareCatalogState } from './catalogSession';
import { createSupplierCatalog, type SupplierCatalog } from '../domain/supplierCatalog';
import { snapshotSupplierContext } from '../domain/supplierContext';
import { freezeAcceptedDocuments } from './acceptedDocumentContext';
import { activeTransferPosting, assertTransferPostingAvailable, ordersNeedRecalculation, postingTimeoutMs } from '../domain/transferPosting';
import { canonicalLegacyBranch, legacyMinMaxBranchNames } from '../domain/legacyMinMaxBranches';
import { RebalanceError } from '../domain/rebalancing/types';
import type { OrderQtyEdit } from '../domain/types';
import { canReconcileOrder } from './invoiceOrders';

export function workspaceFromState(state: AppState): StoredWorkspace {
  const {
    minMax,
    suppliers,
    minMaxFileName,
    supplierFileName,
    minMaxIssues,
    supplierIssues,
    supplierAssignments,
    edits,
    settings,
    reviewedOrderIds,
    exportedOrderIds,
    exportedOrders,
    page,
    rebalance,
    uiPreferences,
    rawImports,
  } = state;
  return {
    schemaVersion: 1,
    workspaceId: state.workspaceId,
    revision: state.workspaceRevision,
    ...(state.appBoxQuantityRevision === undefined ? {} : { appBoxQuantityRevision: state.appBoxQuantityRevision }),
    snapshotId: state.snapshotId,
    createdAt: state.workspaceCreatedAt,
    updatedAt: new Date().toISOString(),
    data: {
      minMax,
      suppliers,
      minMaxFileName,
      supplierFileName,
      minMaxIssues,
      supplierIssues,
      ...(supplierAssignments === undefined ? {} : { supplierAssignments }),
      ...(state.supplierContext || state.catalog ? {
        supplierContext: state.supplierContext ?? snapshotSupplierContext(state.catalog!),
      } : {}),
      edits,
      settings,
      reviewedOrderIds,
      exportedOrderIds,
      ...(exportedOrders === undefined ? {} : { exportedOrders }),
      page,
      rebalance,
      uiPreferences,
      rawImports,
    },
  };
}
export function stateFromWorkspace(w: StoredWorkspace): AppState {
  const state = createInitialState({
    ...w.data,
    workspaceId: w.workspaceId,
    workspaceRevision: w.revision,
    ...(w.appBoxQuantityRevision === undefined ? {} : { appBoxQuantityRevision: w.appBoxQuantityRevision }),
    snapshotId: w.snapshotId,
    workspaceCreatedAt: w.createdAt,
  });
  const { minMax, minMaxIssues } = state;
  const names = legacyMinMaxBranchNames(minMax, minMaxIssues);
  if (!minMax || !names.size) return state;

  const canonical = (branch: string) => canonicalLegacyBranch(branch, names);
  const edits = new Map<string, OrderQtyEdit>();
  for (const edit of state.edits) {
    const branch = canonical(edit.branch);
    const key = JSON.stringify([edit.skuCode, branch]);
    // An edit already using the canonical address takes precedence over an obsolete alias.
    if (branch === edit.branch || !edits.has(key))
      edits.set(key, branch === edit.branch ? edit : { ...edit, branch });
  }
  const normalized: AppState = {
    ...state,
    minMaxBranchNamesRepaired: true,
    minMax: { ...minMax, branchStocks: minMax.branchStocks.map((row) => {
      const branch = canonical(row.branch);
      return branch === row.branch ? row : { ...row, branch };
    }) },
    minMaxIssues: minMaxIssues.map((issue) => {
      if (issue.branch === undefined) return issue;
      const branch = canonical(issue.branch);
      return branch === issue.branch ? issue : { ...issue, branch };
    }),
    edits: [...edits.values()],
  };
  if (state.reviewedOrderIds.length || state.exportedOrderIds.length) {
    const registry = state.rebalance.registry.length
      ? state.rebalance.registry
      : minMax.branches.map(name => ({ id: name, name, active: true, aliases: [] }));
    let unchanged: (id: string) => boolean;
    try {
      const originalOrders = derive({ ...state, rebalance: { ...state.rebalance, registry } }).projection.orders;
      const affected = changedOrderIds(originalOrders, derive(normalized).projection.orders);
      unchanged = (id) => !affected.has(id);
      const previousExports = new Set(state.exportedOrderIds.filter(id => affected.has(id)));
      for (const { id } of state.exportedOrders ?? []) previousExports.delete(id);
      if (previousExports.size) {
        const reconstructed = originalOrders
          .filter(order => previousExports.has(order.id) && canReconcileOrder(order, true))
          .map(({ reviewed: _reviewed, manualEditCount: _manualEditCount, ...order }) => ({
            ...order, archivedBasis: 'session' as const,
          }));
        if (reconstructed.length) normalized.exportedOrders = [...(state.exportedOrders ?? []), ...reconstructed];
      }
    } catch (error) {
      // Keep damaged reports open for inspection even if their orders cannot be calculated.
      if (!(error instanceof RebalanceError)) throw error;
      const affectedBranches = new Set(names.values());
      unchanged = (id) => {
        const branch = id.split('\0', 1)[0]!;
        return !affectedBranches.has(canonical(branch));
      };
    }
    normalized.reviewedOrderIds = state.reviewedOrderIds.filter(unchanged);
    normalized.exportedOrderIds = state.exportedOrderIds.filter(unchanged);
  }
  return normalized;
}
function sameRebalanceData(previous: AppState, next: AppState, ...ignoredFields: (keyof AppState['rebalance'])[]): boolean {
  const keys = new Set([...Object.keys(previous.rebalance), ...Object.keys(next.rebalance)]);
  return [...keys].every((key) =>
    ignoredFields.some(field => field === key) || rebalanceViewKeys.some((viewKey) => viewKey === key) ||
    previous.rebalance[key as keyof AppState['rebalance']] === next.rebalance[key as keyof AppState['rebalance']],
  );
}

function hasViewChanges(previous: AppState, next: AppState): boolean {
  return next.page !== previous.page || next.uiPreferences !== previous.uiPreferences ||
    rebalanceViewKeys.some((key) => next.rebalance[key] !== previous.rebalance[key]);
}

export function isOlderWorkspaceVersion(candidate: AppState, current: AppState) {
  return candidate.workspaceRevision < current.workspaceRevision ||
    (candidate.workspaceRevision === current.workspaceRevision &&
      (candidate.appBoxQuantityRevision ?? 0) < (current.appBoxQuantityRevision ?? 0));
}

export function createWorkspaceSession({
  initial,
  save,
  saveView,
  loadLatest,
  atomicPosting = false,
  recoverCatalog = async (data) => createSupplierCatalog(data),
  publish,
  id = () => crypto.randomUUID(),
}: {
  initial: AppState;
  save: (
    w: StoredWorkspace,
    expected: number,
    files?: WorkspaceFile[],
    options?: WorkspaceSaveOptions,
  ) => Promise<void>;
  saveView?: (id: string, previous: WorkspaceView, next: WorkspaceView) => Promise<void>;
  loadLatest?: () => Promise<AppState | null>;
  atomicPosting?: boolean;
  recoverCatalog?: (data: WorkspaceData) => Promise<SupplierCatalog | null>;
  publish: (state: AppState) => void;
  id?: () => string;
}) {
  let state = initial,
    tail = Promise.resolve();
  function adoptLatest(latest: AppState): AppState {
    return {
      ...applyWorkspaceView(latest, workspaceView(state)),
      importEpoch: state.importEpoch,
      toast: state.toast,
      minMaxLoading: state.minMaxLoading,
      supplierLoading: state.supplierLoading,
      storageError: state.storageError ?? null,
    };
  }
  async function persist(patch: StatePatch, previous: AppState, postingToken?: string, postingReservation = false): Promise<void> {
    const update = typeof patch === 'function' ? patch(previous) : patch;
    if (!Object.keys(update).length) return;
    const viewOnly = Object.keys(update).every((key) =>
      key === 'page' || key === 'uiPreferences' || key === 'rebalance' || key === 'toast',
    ) && (!update.rebalance || sameRebalanceData(previous, { ...previous, rebalance: update.rebalance }));
    if (!viewOnly || postingToken) assertTransferPostingAvailable(previous.rebalance, postingToken);
    if (
      previous.supplierAssignments !== undefined &&
      update.suppliers !== undefined
    ) {
      return;
    }
    let next: AppState = {
      ...previous,
      ...update,
      workspaceRevision: previous.workspaceRevision + 1,
    };
    const minMaxChanged = next.minMax !== previous.minMax;
    if (!minMaxChanged) {
      const accepted = freezeAcceptedDocuments(previous, next.rebalance.accepted);
      if (accepted !== next.rebalance.accepted) next = { ...next, rebalance: { ...next.rebalance, accepted } };
    }
    const replaced =
      minMaxChanged &&
      previous.minMax !== null &&
      previous.supplierAssignments !== undefined;
    if (
      next.supplierAssignments === undefined &&
      next.minMax &&
      next.suppliers &&
      (minMaxChanged ||
        next.suppliers !== previous.suppliers ||
        update.page === 'all')
    )
      next.supplierAssignments = seedSupplierAssignments(
        next.suppliers.history,
      );
    next = prepareCatalogState(previous, next);
    if (!previous.catalog && next.catalog && !update.catalog) {
      next.catalog = await recoverCatalog(next);
      if (!next.catalog) throw new Error('CATALOG_INITIALIZATION: не удалось подготовить справочник');
    }
    if (next.catalog && (next.catalog !== previous.catalog || minMaxChanged)) {
      next = { ...next, supplierContext: snapshotSupplierContext(next.catalog) };
    }
    const viewChanged = hasViewChanges(previous, next);
    if (
      saveView &&
      next.catalog === previous.catalog &&
      next.supplierAssignments === previous.supplierAssignments &&
      viewOnly &&
      sameRebalanceData(previous, next)
    ) {
      const view = workspaceView(next);
      if (viewChanged && previous.workspaceRevision >= 0)
        await saveView(previous.workspaceId, workspaceView(previous), view);
      const published = {
        ...applyWorkspaceView(state, view),
        toast: update.toast === undefined ? state.toast : update.toast,
      };
      reusePurchasingProjection(state, published);
      state = published;
      publish(published);
      return;
    }
    if (minMaxChanged)
      next.rebalance = {
        ...next.rebalance,
        registry: reconcileRegistry(
          next.rebalance.registry,
          next.minMax?.branches ?? [],
          id,
        ),
      };
    if (replaced)
      next = {
        ...next,
        workspaceId: id(),
        snapshotId: id(),
        workspaceRevision: 0,
        workspaceCreatedAt: new Date().toISOString(),
        edits: [],
        reviewedOrderIds: [],
        exportedOrderIds: [],
        exportedOrders: [],
        rebalance: {
          ...next.rebalance,
          accepted: [],
          acceptedRevision: 0,
          postedAt: undefined,
          ordersApplied: undefined,
          transferPosting: undefined,
          proposal: null,
          selectedLineIds: [],
          rejectedLineIds: [],
        },
      };
    const didRecalculateOrders =
      ordersNeedRecalculation(previous.rebalance) && !ordersNeedRecalculation(next.rebalance) &&
      previous.rebalance.accepted === next.rebalance.accepted;
    if (
      !minMaxChanged && !didRecalculateOrders &&
      (previous.edits !== next.edits ||
        previous.settings !== next.settings ||
        previous.supplierAssignments !== next.supplierAssignments ||
        previous.supplierContext !== next.supplierContext ||
        previous.catalog !== next.catalog)
    ) {
      const scoped = previous.edits !== next.edits
        ? reconcileOrderQtyEdits(previous, next)
        : null;
      if (scoped) {
        next = scoped;
      } else {
        const before = derive(previous);
        const after = derive(next);
        const affected = changedOrderIds(
          before.projection.orders,
          after.projection.orders,
        );
        if (affected.size) {
          const reconciled = {
            ...next,
            reviewedOrderIds: next.reviewedOrderIds.filter(
              (id) => !affected.has(id),
            ),
            exportedOrderIds: next.exportedOrderIds.filter(
              (id) => !affected.has(id),
            ),
          };
          reusePurchasingProjection(next, reconciled);
          next = reconciled;
        }
      }
    }
    let sharedMetadata: WorkspaceSaveOptions['sharedMetadata'] = postingReservation ? 'transfer-posting' :
      Object.keys(update).length === 1 && update.rebalance &&
      previous.rebalance.selectedLineIds !== next.rebalance.selectedLineIds &&
      next.catalog === previous.catalog &&
      sameRebalanceData(previous, next, 'selectedLineIds')
        ? 'transfer-selection' : undefined;
    // Only a new proposal and its cleared selections are independent of order input.
    // Accepting transfers, posting and changing the underlying plan retain the full guard.
    if (Object.keys(update).length === 1 && update.rebalance && next.catalog === previous.catalog &&
        next.rebalance.proposal && next.rebalance.proposal.runId !== previous.rebalance.proposal?.runId &&
        !next.rebalance.selectedLineIds.length && !next.rebalance.rejectedLineIds.length &&
        sameRebalanceData(previous, next, 'proposal', 'selectedLineIds', 'rejectedLineIds')) {
      sharedMetadata = { transferCalculation: true };
    }
    if (update.exportedOrders && update.exportedOrderIds && Object.keys(update).length === 2) {
      const prior = new Set(previous.exportedOrders);
      const exported = update.exportedOrders.filter(order => !prior.has(order));
      const ids = new Set(exported.map(order => order.id));
      const suppliers = new Set(exported.map(order => order.supplier));
      // Include zero-quantity lines and all branches contributing to a shared minimum.
      sharedMetadata = { orderExport: derive(previous).projection.orders.filter(order =>
        previous.settings.thresholdMode === 'SUPPLIER_TOTAL' ? suppliers.has(order.supplier) : ids.has(order.id)) };
    }
    reusePurchasingProjection(previous, next);
    const stored = workspaceFromState(next);
    if (replaced && previous.workspaceRevision >= 0)
      stored.previousActive = {
        workspaceId: previous.workspaceId,
        revision: previous.workspaceRevision,
      };
    await save(
      stored,
      replaced ? -1 : previous.workspaceRevision,
      update.pendingFiles ?? [],
      {
        ...(next.catalog && next.catalog !== previous.catalog ? {
          catalog: { expectedRevision: previous.catalog?.revision ?? -1, value: next.catalog },
        } : {}),
        reuseSources: !replaced && !minMaxChanged && !previous.minMaxBranchNamesRepaired && next.suppliers === previous.suppliers &&
          next.minMaxIssues === previous.minMaxIssues && next.supplierIssues === previous.supplierIssues,
        updateView: viewChanged || replaced || previous.workspaceRevision < 0,
        ...(sharedMetadata && { sharedMetadata }),
        ...(viewChanged && !replaced && previous.workspaceRevision >= 0
          ? { previousView: workspaceView(previous) }
          : {}),
      },
    );
    const published = {
      ...next,
      pendingFiles: [],
      storageError: null,
      page: update.page ?? state.page,
      toast: update.toast === undefined ? state.toast : update.toast,
      minMaxLoading: update.minMaxLoading ?? state.minMaxLoading,
      supplierLoading: update.supplierLoading ?? state.supplierLoading,
    };
    delete published.minMaxBranchNamesRepaired;
    reusePurchasingProjection(next, published);
    state = published;
    publish(published);
  }

  return {
    getState: () => state,
    postTransfers(expectedRevision: number, patch: (current: AppState) => Partial<AppState>): Promise<void> {
      const operation = tail.then(async () => {
        assertTransferPostingAvailable(state.rebalance);
        if (state.workspaceRevision !== expectedRevision) throw new WorkspaceConflictError();
        if (atomicPosting) {
          const update = patch(state);
          await persist({ ...update, rebalance: { ...(update.rebalance ?? state.rebalance), transferPosting: undefined } }, state);
          return;
        }
        const token = id();
        await persist({
          rebalance: {
            ...state.rebalance,
            transferPosting: { token, expiresAt: Date.now() + postingTimeoutMs },
          },
        }, state, undefined, true);
        try {
          // A large document may finish preparing the first write after its lease
          // has elapsed. Renew against that exact revision before applying the batch.
          if (!activeTransferPosting(state.rebalance)) {
            await persist({ rebalance: { ...state.rebalance,
              transferPosting: { token, expiresAt: Date.now() + postingTimeoutMs },
            } }, state, undefined, true);
          }
          const update = patch(state);
          await persist({
            ...update,
            rebalance: { ...(update.rebalance ?? state.rebalance), transferPosting: undefined },
          }, state, token);
        } catch (error) {
          if (state.rebalance.transferPosting?.token === token) {
            // The same revision check protects recovery if the save reached the server
            // or another tab took over after expiration.
            await persist({
              rebalance: { ...state.rebalance, transferPosting: undefined },
            }, state, activeTransferPosting(state.rebalance)?.token, true).catch(() => undefined);
          }
          throw error;
        }
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
    restore(workspace: StoredWorkspace): Promise<void> {
      const operation = tail.then(async () => {
        assertTransferPostingAvailable(state.rebalance);
        const { appBoxQuantityRevision: _quantityRevision, minMaxBranchNamesRepaired: _repaired, ...restored } =
          stateFromWorkspace(workspace);
        const next = attachSupplierCatalog({
          ...restored,
          rebalance: { ...restored.rebalance, transferPosting: undefined },
          importEpoch: state.importEpoch + 1,
          workspaceId: id(),
          snapshotId: workspace.snapshotId,
          workspaceRevision: 0,
          workspaceCreatedAt: new Date().toISOString(),
        }, state.catalog ?? await recoverCatalog(workspace.data));
        const stored = workspaceFromState(next);
        if (state.workspaceRevision >= 0)
          stored.previousActive = {
            workspaceId: state.workspaceId,
            revision: state.workspaceRevision,
          };
        await save(stored, -1, [], next.catalog && next.catalog !== state.catalog ? {
          catalog: { expectedRevision: state.catalog?.revision ?? -1, value: next.catalog },
        } : undefined);
        state = next;
        publish(next);
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
    transient(patch: Partial<AppState>) {
      const next = { ...state, ...patch };
      reusePurchasingProjection(state, next);
      state = next;
      publish(next);
    },
    synchronize(load: () => Promise<AppState | null>): Promise<void> {
      const operation = tail.then(async () => {
        const latest = await load();
        if (!latest || latest.workspaceId !== state.workspaceId ||
            (latest.snapshotId !== state.snapshotId && state.workspaceRevision >= 0) ||
            isOlderWorkspaceVersion(latest, state)) return;
        state = adoptLatest(latest);
        publish(state);
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
    commit(patch: StatePatch, rebase?: WorkspaceRebaseCheck): Promise<void> {
      const operation = tail.then(async () => {
        let previous = state;
        for (let attempt = 0; ; attempt++) {
          try {
            await persist(patch, previous);
            return;
          } catch (error) {
            if (!rebase || !loadLatest || !(error instanceof WorkspaceConflictError) || attempt >= 2)
              throw error;
            const latest = await loadLatest();
            if (!latest || latest.workspaceId !== previous.workspaceId ||
                latest.snapshotId !== previous.snapshotId ||
                isOlderWorkspaceVersion(latest, previous) ||
                (latest.workspaceRevision === previous.workspaceRevision &&
                  latest.appBoxQuantityRevision === previous.appBoxQuantityRevision &&
                  latest.catalog?.revision === previous.catalog?.revision)) throw error;
            rebase(previous, latest);
            previous = adoptLatest(latest);
          }
        }
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
  };
}
