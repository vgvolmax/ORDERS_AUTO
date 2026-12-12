import { activeTransferPosting, assertTransferPostingAvailable, postingStatusMessage } from '../domain/transferPosting';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DemandPage } from '../features/demand/DemandPage';
import { AppBoxWorkspaceHistoryPage } from '../features/workspaces/AppBoxWorkspaceHistoryPage';
import { WorkspaceHistoryPage } from '../features/workspaces/WorkspaceHistoryPage';
import { RebalancingPage } from '../features/rebalancing/RebalancingPage';
import { ImportPage } from '../features/import/ImportPage';
import { InvoicesPage, type InvoiceDraftSelection } from '../features/invoices/InvoicesPage';
import { OrdersPage } from '../features/orders/OrdersPage';
import { SuppliersPage } from '../features/suppliers/SuppliersPage';
import { StoreContext, type Store, type AppState, type StatePatch, type WorkspaceRebaseCheck } from './appStore';
import { createInitialState } from './initialState';
import { createWorkspaceSession, isOlderWorkspaceVersion, stateFromWorkspace } from './workspaceSession';
import { loadActiveWorkspace, loadWorkspaceFile, saveWorkspace, saveWorkspaceView } from '../persistence/workspaces';
import { loadOrCreateSupplierCatalog, recoverSupplierCatalog } from '../persistence/supplierCatalog';
import { loadOrderExportRecovery, saveOrderExportRecovery, type OrderExportRecord } from '../persistence/orderExportRecovery';
import { attachSupplierCatalog } from './catalogSession';
import { useBeforeUnloadWarning } from './useBeforeUnloadWarning';
import { usePageScroll } from './usePageScroll';
import { AppToast } from '../components/AppToast';
import { Dialog, DialogNotice } from '../components/Dialog';
import { Button } from '../components/ui';
import { ordersDocument, type OrdersDocument } from '../appbox/ordersDocument';
import { createQuantityEditor } from '../appbox/quantityEditor';
import { createSessionRefresh, type SessionRefreshReason } from '../appbox/sessionRefresh';
import { connectHostAutosave } from '../appbox/autosaveLifecycle';
import { save } from '../export/download';
import { WorkspaceConflictError } from '../domain/workspace';
import { WorkspaceMasthead, WorkspaceSidebar } from './WorkspaceChrome';

const noQuantityDraft = () => false;
const noQuantitySubscription = () => () => {};

type RemoteSession = Awaited<ReturnType<OrdersDocument['loadSession']>>;

function stateFromRemote({ document, workspace, catalog, catalogRevision }: RemoteSession) {
  const initial = workspace
    ? stateFromWorkspace(workspace)
    : createInitialState({ workspaceId: document.id });
  if (catalogRevision !== null && !initial.minMax) initial.page = 'suppliers';
  return attachSupplierCatalog(initial, catalog);
}

export function App() {
  const [state, setState] = useState<AppState>(() => createInitialState());
  const [initializing, setInitializing] = useState(true);
  const [pending, setPending] = useState(0);
  const pendingWrites = useRef(0);
  const [retry, setRetry] = useState(0);
  const shared = ordersDocument();
  const refreshShared = useRef<(reason: SessionRefreshReason) => Promise<void>>(async () => {});
  const [, updateBusyCells] = useState(0);
  const quantityEditor = useMemo(() => shared && createQuantityEditor(async (address, onLost) => {
    const edit = await shared.beginQuantity(address, onLost);
    return { ...edit, async save(qty) {
      const saved = await edit.save(qty);
      await refreshShared.current('confirmed-work');
      return saved;
    } };
  }, shared.saves.setDraft), [shared]);
  const quantityDirty = useSyncExternalStore(quantityEditor?.subscribe ?? noQuantitySubscription,
    quantityEditor?.hasDirty ?? noQuantityDraft);
  const savingShared = useSyncExternalStore(shared?.saves.subscribe ?? noQuantitySubscription,
    shared?.saves.pending ?? noQuantityDraft);
  useBeforeUnloadWarning(quantityDirty || savingShared);
  const [checkingSave, setCheckingSave] = useState(false);
  const [checkNeeded, setCheckNeeded] = useState(false);
  useEffect(() => {
    if (!shared) return;
    const stopWatching = shared.observeSaves();
    const disconnect = connectHostAutosave(shared.saves);
    const unsubscribe = shared.saves.subscribe(() => setCheckNeeded(shared.saves.needsCheck()));
    return () => { unsubscribe(); disconnect?.(); stopWatching(); };
  }, [shared]);
  const [sharedSession, setSharedSession] = useState<RemoteSession>();
  const [remoteChanged, setRemoteChanged] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const actionBlocked = checkNeeded ? 'Сначала проверьте сохранение в AppBox.'
    : savingShared ? 'Дождитесь сохранения изменений.'
    : quantityDirty ? 'Сохраните или отмените правку количества.'
    : refreshError || (remoteChanged ? 'Обновите данные сеанса.' : '');
  // An export may spend several seconds building a file. Check live state again
  // immediately before download, even if the click came from an older render.
  const currentBlock = useRef(actionBlocked);
  currentBlock.current = actionBlocked;
  const checkAction = () => {
    if (shared && session.current?.getState().catalog?.revision !== state.catalog?.revision)
      throw new WorkspaceConflictError('Справочник изменился. Проверьте данные и повторите действие.');
    if (shared && (currentBlock.current || shared.saves.pending() || quantityEditor?.hasDirty()))
      throw new WorkspaceConflictError(currentBlock.current || 'Завершите правку и повторите действие.');
  };
  const [invoiceContext, setInvoiceContext] = useState<{
    workspaceId: string; sourceId?: string | undefined; orderIds?: string[] | undefined; sequence: number;
  } | null>(null);
  const [invoiceExit, setInvoiceExit] = useState<{
    run: () => void; kind: 'source' | 'basis' | 'leave';
  } | null>(null);
  const invoiceDirty = useRef(false);
  const invoiceSelection = useRef<InvoiceDraftSelection | null>(null);
  const [hasInvoiceDraft, setHasInvoiceDraft] = useState(false);
  const unsavedInvoiceDraft = useCallback(() =>
    invoiceDirty.current || Boolean(invoiceSelection.current?.hasUnsavedFiles), []);
  const reportInvoiceDraft = useCallback(() => {
    const dirty = unsavedInvoiceDraft();
    setHasInvoiceDraft(dirty);
    shared?.saves.setDraft('invoice', dirty ? () => {
      invoiceDirty.current = false;
      invoiceSelection.current = null;
      setInvoiceContext((current) => current && { ...current, sequence: current.sequence + 1 });
    } : undefined);
  }, [shared, unsavedInvoiceDraft]);
  const rememberInvoiceSelection = useCallback((selection: InvoiceDraftSelection | null) => {
    invoiceSelection.current = selection;
    reportInvoiceDraft();
  }, [reportInvoiceDraft]);
  const markInvoiceDirty = useCallback((dirty: boolean) => {
    invoiceDirty.current = dirty;
    reportInvoiceDraft();
  }, [reportInvoiceDraft]);
  const orderExportKey = JSON.stringify([state.workspaceId, state.snapshotId]);
  const [loadedOrderExportKey, setLoadedOrderExportKey] = useState('');
  const [pendingOrderExports, setPendingOrderExports] = useState(() =>
    new Map<string, { record: OrderExportRecord; stored: boolean }>());
  const hasOrders = Boolean(state.minMax);
  useEffect(() => {
    if (initializing || !hasOrders) return;
    let active = true;
    void loadOrderExportRecovery(orderExportKey).then((record) => {
      if (active && record) setPendingOrderExports((current) => current.has(orderExportKey) ? current
        : new Map(current).set(orderExportKey, { record, stored: true }));
    }).catch(() => undefined).finally(() => {
      if (active) setLoadedOrderExportKey(orderExportKey);
    });
    return () => { active = false; };
  }, [orderExportKey, initializing, hasOrders]);
  const session = useRef<ReturnType<typeof createWorkspaceSession> | null>(
    null,
  );
  const owner = session.current;
  const posting = activeTransferPosting(state.rebalance);
  const [, refreshPosting] = useState(0);
  useEffect(() => {
    if (!posting) return;
    const timer = window.setTimeout(
      () => refreshPosting((value) => value + 1),
      Math.max(0, posting.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [posting]);
  useEffect(() => {
    shared?.saves.setReady(!initializing && Boolean(owner));
  }, [shared, initializing, owner]);

  const runSaving = async <T,>(task: () => Promise<T>, reportToHost = true): Promise<T> => {
    pendingWrites.current++;
    setPending((n) => n + 1);
    try {
      return await (shared && reportToHost ? shared.saves.run(task) : task());
    } finally {
      pendingWrites.current--;
      setPending((n) => n - 1);
    }
  };
  const commit = async (patch: StatePatch, rebase?: WorkspaceRebaseCheck) => {
    if (owner !== session.current) return;
    if (!owner) throw new Error('Локальное хранилище ещё не готово');
    const pageOnly = typeof patch !== 'function' && Object.keys(patch).every((key) => key === 'page');
    try {
      await runSaving(() => owner.commit((current) =>
        owner !== session.current
          ? {}
          : typeof patch === 'function'
            ? patch(current)
            : patch,
        rebase,
      ), !pageOnly);
    } catch (error) {
      const remoteConflict = shared && error instanceof WorkspaceConflictError;
      if (remoteConflict && owner === session.current) setRemoteChanged(true);
      if (owner === session.current && !(remoteConflict && rebase))
        owner.transient({
          storageError:
            error instanceof Error
              ? error.message
              : 'Не удалось сохранить сеанс',
          toast: 'Изменения не сохранены. Предыдущая версия сеанса сохранена.',
        });
      throw error;
    }
  };
  const restore = async (
    workspace: Parameters<
      NonNullable<import('./appStore').Store['restore']>
    >[0],
  ) => {
    if (owner !== session.current) return;
    if (!owner) throw new Error('Локальное хранилище ещё не готово');
    setPending((n) => n + 1);
    try {
      await owner.restore(workspace);
    } catch (error) {
      if (owner === session.current)
        owner.transient({
          storageError:
            error instanceof Error
              ? error.message
              : 'Ошибка восстановления сеанса',
        });
      throw error;
    } finally {
      setPending((n) => n - 1);
    }
  };
  const set = (patch: StatePatch) => {
    if (owner !== session.current) return;
    if (
      typeof patch !== 'function' &&
      Object.keys(patch).every((key) =>
        ['toast', 'minMaxLoading', 'supplierLoading', 'storageError'].includes(
          key,
        ),
      )
    ) {
      if (owner?.getState().importEpoch === state.importEpoch)
        owner.transient(patch);
      return;
    }
    void commit(patch).catch(() => undefined);
  };
  useEffect(() => {
    let cancelled = false;
    const importEpoch =
      (session.current?.getState().importEpoch ?? state.importEpoch) + 1;
    // Invalidate callbacks from the previous owner before reading storage.
    session.current = null;
    setInitializing(true);
    setRemoteChanged(false);
    setRefreshError('');
    void (async () => {
      try {
        const remote = shared ? await shared.loadSession() : undefined;
        const active = remote ? null : await loadActiveWorkspace();
        const initial = remote ? stateFromRemote(remote) : attachSupplierCatalog(
          active ? stateFromWorkspace(active) : createInitialState(),
          await loadOrCreateSupplierCatalog(active),
        );
        if (!cancelled) {
          initial.importEpoch = importEpoch;
          setSharedSession(remote);
          const nextSession: ReturnType<typeof createWorkspaceSession> =
            createWorkspaceSession({
              initial,
              save: saveWorkspace,
              atomicPosting: Boolean(shared),
              saveView: saveWorkspaceView,
              ...(shared && { async loadLatest() {
                const prepared = await shared.prepareSession();
                if (prepared.session.workspaceCatalog) {
                  prepared.activate();
                  if (session.current === nextSession) setSharedSession(prepared.session);
                } else await shared.checkCatalog();
                return stateFromRemote(prepared.session);
              } }),
              recoverCatalog: recoverSupplierCatalog,
              publish: (next) => {
                if (session.current === nextSession) setState(next);
              },
            });
          session.current = nextSession;
          setState(initial);
        }
      } catch (error) {
        if (!cancelled)
          setState((current) => ({
            ...current,
            storageError:
              error instanceof Error
                ? error.message
                : 'Не удалось восстановить сеанс',
          }));
      } finally {
        if (!cancelled) setInitializing(false);
      }
    })();
    return () => {
      cancelled = true;
      session.current = null;
    };
  }, [retry, shared]);

  useEffect(() => {
    if (!shared || !sharedSession || initializing) return;
    const owner = session.current;
    if (!owner) return;
    let current = true;
    let sourceCheckAt = 0;
    let refreshRequired = false;
    const active = () => current && owner === session.current;
    const check = createSessionRefresh(async reasons => {
      const confirmed = reasons.has('confirmed-work') || reasons.has('confirmed-catalog');
      if (!active() || (!confirmed && pendingWrites.current !== 0)) return;
      const workChanged = reasons.has('work') || reasons.has('confirmed-work');
      const checkSource = refreshRequired || reasons.has('source') || reasons.has('confirmed-catalog') ||
        (reasons.has('poll') && Date.now() - sourceCheckAt >= 8000);
      try {
        const changed = refreshRequired || workChanged || confirmed || await shared.hasUpdate(checkSource);
        if (!active()) return;
        if (changed) {
          let deferred = true;
          await owner.synchronize(async () => {
            if (!active()) return null;
            const prepared = await shared.prepareSession(!checkSource);
            if (!active()) return null;
            const next = stateFromRemote(prepared.session);
            const saved = owner.getState();
            if (next.workspaceId !== saved.workspaceId ||
                (next.snapshotId !== saved.snapshotId && saved.workspaceRevision >= 0) ||
                isOlderWorkspaceVersion(next, saved)) return null;
            // The empty document has no business snapshot until the first successful save.
            if (next.workspaceRevision < 0) next.snapshotId = saved.snapshotId;
            prepared.activate();
            setSharedSession(prepared.session);
            deferred = false;
            return { ...next, page: saved.page };
          });
          if (active()) {
            refreshRequired = deferred;
            setRemoteChanged(deferred);
          }
        } else {
          setRemoteChanged(false);
        }
        if (active()) {
          if (checkSource) sourceCheckAt = Date.now();
          setRefreshError('');
        }
      } catch {
        refreshRequired = true;
        if (active()) setRefreshError(confirmed
          ? 'Изменения сохранены. Не удалось обновить данные сеанса.'
          : 'Не удалось проверить актуальность сеанса AppBox.');
      }
    });
    refreshShared.current = check;
    const watcher = shared.watchQuantities(() => updateBusyCells(value => value + 1),
      scope => void check(scope === 'catalog' ? 'source' : 'work'),
      () => {
        refreshRequired = true;
        if (active()) setRefreshError('Не удалось проверить актуальность сеанса AppBox.');
      }, () => refreshRequired);
    const timer = watcher.fullCoverage ? undefined
      : window.setInterval(() => void check('poll'), watcher.watchingWork ? 8000 : 2500);
    const focused = () => void check('source');
    if (!watcher.fullCoverage) window.addEventListener('focus', focused);
    return () => {
      current = false;
      watcher.stop();
      window.clearInterval(timer);
      window.removeEventListener('focus', focused);
    };
  }, [shared, Boolean(sharedSession), initializing]);

  useEffect(() => {
    if (!state.toast) {
      return undefined;
    }
    const timer = window.setTimeout(() => set({ toast: null }), 3500);
    return () => window.clearTimeout(timer);
  }, [state.toast]);

  usePageScroll(
    state.page,
    state.workspaceId,
    !initializing && Boolean(session.current),
  );

  useEffect(() => {
    if (state.page === 'invoices' && invoiceContext?.workspaceId !== state.workspaceId)
      setInvoiceContext({ workspaceId: state.workspaceId, sequence: 0 });
  }, [state.page, state.workspaceId, invoiceContext?.workspaceId]);

  if (initializing) {
    return <div className="boot">Загрузка сохранённых настроек…</div>;
  }

  if (!session.current)
    return (
      <main>
        <h1>Не удалось открыть сохранённый сеанс</h1>
        <p role="alert">{state.storageError}</p>
        <button onClick={() => setRetry((n) => n + 1)}>
          Повторить загрузку
        </button>
      </main>
    );
  const protectedInvoiceDraft = () => invoiceDirty.current || Boolean(invoiceSelection.current?.hasFiles);
  const leaveInvoice = (navigate: () => void) => {
    if (shared && state.page === 'invoices' && protectedInvoiceDraft()) {
      setInvoiceExit({ run: navigate, kind: 'leave' });
    } else {
      navigate();
    }
  };
  const navigation = {
    page: state.page,
    branches: state.minMax && (state.catalog || state.supplierAssignments) ? state.minMax.branches : undefined,
    invoiceHistoryAccess: Boolean(sharedSession?.document.workspace),
    supplierAccess: Boolean(sharedSession && (sharedSession.workspaceCatalog || !sharedSession.document.workspace) &&
      (!sharedSession.catalogReadOnly || sharedSession.catalogRevision !== null)),
    onNavigate: (page: AppState['page']) => {
      if (page === 'invoices' && invoiceContext?.workspaceId !== state.workspaceId)
        setInvoiceContext({ workspaceId: state.workspaceId, sequence: 0 });
      set({ page });
    },
    onImport: () => {
      if (state.page !== 'import') {
        leaveInvoice(() => owner?.transient({ page: 'import' }));
      }
    },
  };
  const activeInvoice = invoiceContext?.workspaceId === state.workspaceId ? invoiceContext : null;
  const openInvoiceSource = (sourceId?: string, orderIds?: string[]) => {
    const selection = invoiceSelection.current;
    const sameOrders = activeInvoice && selection?.comparing && orderIds?.length &&
        selection.sourceId === (sourceId ?? state.workspaceId) &&
        selection.orderIds.length === orderIds.length && orderIds.every((id) => selection.orderIds.includes(id));
    if (sameOrders && selection?.basis === 'preferred') {
      set({ page: 'invoices' });
      return;
    }
    const open = () => {
      setInvoiceContext((previous) => ({
        workspaceId: state.workspaceId, sourceId, orderIds, sequence: (previous?.sequence ?? 0) + 1,
      }));
      set({ page: 'invoices' });
    };
    if (protectedInvoiceDraft()) setInvoiceExit({ run: open, kind: sameOrders ? 'basis' : 'source' });
    else open();
  };
  const refreshSession = () => {
    const reload = () => setRetry((n) => n + 1);
    if (protectedInvoiceDraft()) {
      setInvoiceExit({ run: reload, kind: 'source' });
    } else reload();
  };
  const report = state.rawImports.minMax;
  const postTransfers: Store['postTransfers'] = async (revision, patch) => {
    if (!owner || owner !== session.current) throw new WorkspaceConflictError();
    try {
      checkAction();
      await runSaving(() => owner.postTransfers(revision, patch));
    } catch (error) {
      if (shared && error instanceof WorkspaceConflictError && owner === session.current) setRemoteChanged(true);
      throw error;
    }
  };
  async function downloadMinMax() {
    if (!report) return;
    try {
      const file = await loadWorkspaceFile(report.fileId);
      if (!file) throw new Error('Отчёт не найден');
      save(new Blob([file.bytes], { type: file.type }), file.name);
    } catch {
      owner?.transient({ toast: 'Не удалось скачать исходный отчёт.' });
    }
  }

  const sharedStore = shared && sharedSession ? {
    team: sharedSession.document.workspace?.name ?? null,
    actionBlocked, checkAction,
    editable: sharedSession.document.role !== 'view',
    ...(sharedSession.document.workspaceSessionRole !== undefined && {
      sessionEditable: sharedSession.document.workspaceSessionRole === 'edit',
    }),
    catalogReadOnly: sharedSession.catalogReadOnly,
    catalogRevision: sharedSession.catalogRevision,
    sourceConnected: sharedSession.sourceConnected,
    workspaceCatalog: sharedSession.workspaceCatalog,
    sourceUnavailable: sharedSession.sourceUnavailable,
    setDraft: shared.saves.setDraft,
    ...(quantityEditor && { quantityEditor, quantityBusy: shared.quantityBusy }),
    async changeTransferCondition(change: Parameters<OrdersDocument['changeTransferCondition']>[0]) {
      if (!owner || owner !== session.current) throw new WorkspaceConflictError();
      try {
        await runSaving(() => shared.changeTransferCondition(change), false);
        await refreshShared.current('confirmed-work');
      } catch (error) {
        if (owner === session.current) owner.transient({
          storageError: error instanceof Error ? error.message : 'Условие перемещения не сохранено.',
        });
        throw error;
      }
    },
    ...(shared.canEditAssignments() && { async beginAssignment(skuCode: string, onLost: (error: Error) => void) {
      assertTransferPostingAvailable(session.current?.getState().rebalance ?? state.rebalance);
      const edit = await shared.beginCatalogAssignment(skuCode, onLost);
      return { ...edit, async save(command: Parameters<typeof edit.save>[0]) {
        await edit.save(command);
        await refreshShared.current('confirmed-catalog');
      } };
    } }),
    async changeCatalog(
      change: Parameters<OrdersDocument['changeCatalog']>[0],
      toast: string,
      base = { catalog: state.catalog, catalogRevision: sharedSession.catalogRevision },
    ) {
      if (!owner || owner !== session.current) throw new Error('Справочник закрыт.');
      await runSaving(async () => {
        await owner.synchronize(async () => {
          if (owner !== session.current) throw new Error('Справочник закрыт.');
          assertTransferPostingAvailable(owner.getState().rebalance);
          const saved = await shared.changeCatalog(change, base);
          if (owner !== session.current) return null;
          setSharedSession({ ...sharedSession, ...saved });
          return attachSupplierCatalog(owner.getState(), saved.catalog);
        });
        if (owner === session.current) owner.transient({
          toast,
          ...(change.kind === 'create' || change.kind === 'restore' ? { page: 'suppliers' } : {}),
        });
      });
    },
    ...(sharedSession.document.workspace && { async openReport(patch: Partial<AppState>) {
      const initial = attachSupplierCatalog(createInitialState({
        settings: state.settings,
        rebalance: {
          ...state.rebalance,
          proposal: null,
          accepted: [],
          acceptedRevision: 0,
          postedAt: undefined,
          ordersApplied: undefined,
          transferPosting: undefined,
          selectedLineIds: [],
          rejectedLineIds: [],
        },
      }), state.catalog);
      const intake = createWorkspaceSession({
        initial,
        async save(value, _expected, files) {
          const id = await shared.openReport(value, files ?? []);
          if (id === sharedSession.document.id)
            owner?.transient({ toast: 'Этот отчёт уже открыт в текущем сеансе.' });
        },
        publish() {},
      });
      await runSaving(() => intake.commit(patch));
    } }),
  } : undefined;
  const viewingCatalog = state.page === 'suppliers' && sharedStore?.catalogRevision != null;
  const viewingInvoiceDraft = state.page === 'invoices' && hasInvoiceDraft;
  const statusTone = checkNeeded || refreshError || remoteChanged ? 'error' : pending || savingShared
    ? 'busy'
    : state.storageError
      ? 'error'
      : quantityDirty || viewingInvoiceDraft || (state.workspaceRevision < 0 && !viewingCatalog)
        ? 'idle'
        : 'saved';
  const status = {
    busy: viewingCatalog ? 'Сохранение справочника…' : 'Сохранение сеанса…',
    error: checkNeeded ? 'Сохранение требует проверки'
      : refreshError || remoteChanged ? 'Требуется обновление данных' : 'Изменения не сохранены',
    idle: quantityDirty ? 'Есть несохранённая правка' : viewingInvoiceDraft ? 'Черновик сверки не сохранён' : 'Начните с загрузки отчётов',
    saved: sharedStore ? !sharedStore.editable ? 'AppBox · Только просмотр'
      : viewingCatalog ? 'Справочник сохранён в AppBox' : 'Сеанс сохранён в AppBox'
      : 'Сеанс сохранён на этом компьютере',
  }[statusTone];

  const saveRecovery = shared && checkNeeded ? (
    <div className="alert" role="status">
      AppBox не подтвердил сохранение. Проверьте запись.{' '}
      <button className="link" disabled={checkingSave} onClick={() => {
        setCheckingSave(true);
        void shared.saves.check().finally(() => setCheckingSave(false));
      }}>
        {checkingSave ? 'Проверяем…' : 'Проверить сохранение'}
      </button>
    </div>
  ) : null;
  const pendingOrderExport = pendingOrderExports.get(orderExportKey);
  const rememberOrderExport = async (record: OrderExportRecord | null) => {
    const stored = await saveOrderExportRecovery(orderExportKey, record).then(() => true, () => false);
    setPendingOrderExports((current) => {
      const next = new Map(current);
      if (record) next.set(orderExportKey, { record, stored });
      else next.delete(orderExportKey);
      return next;
    });
  };

  return (
    <StoreContext.Provider
      value={{ state, set, commit, postTransfers, saving: pending > 0 || Boolean(posting), ...(sharedStore ? { shared: sharedStore } : { restore }) }}
    >
      <DialogNotice.Provider value={saveRecovery}>
      <div className="shell">
        <WorkspaceSidebar {...navigation} />
        <div className="content">
          <WorkspaceMasthead
            {...navigation}
            fileName={state.minMaxFileName}
            status={status}
            statusTone={statusTone}
          />
          {posting && <div className="alert" role="status">{postingStatusMessage(posting)}</div>}
          {saveRecovery}
          {sharedStore && (remoteChanged || refreshError || sharedStore.sourceUnavailable) && (
            <div className="alert" role="status">
              {sharedStore.sourceUnavailable ? 'Общий справочник недоступен. Проверьте источник в AppBox.' :
                remoteChanged ? 'В AppBox есть обновления сеанса или справочника.' : refreshError}{' '}
              <button className="link" disabled={pending > 0 || savingShared || quantityDirty} onClick={refreshSession}>
                Обновить данные
              </button>
            </div>
          )}
          {state.storageError && (
            <div className="alert danger" role="alert">
              Изменения не применены: {state.storageError}{' '}
              {!sharedStore && 'При конфликте другой вкладки откройте сохранённый сеанс заново.'}{' '}
              <button
                className="link"
                disabled={pending > 0 || savingShared || quantityDirty}
                onClick={refreshSession}
              >
                Открыть сохранённый сеанс
              </button>
            </div>
          )}
          {state.page === 'history' ? (
            shared && sharedSession ? (
              <AppBoxWorkspaceHistoryPage
                key={sharedSession.document.id}
                connection={shared}
                document={sharedSession.document}
                saving={pending > 0 || Boolean(posting)}
                onDownloadReport={report ? downloadMinMax : undefined}
              />
            ) : <WorkspaceHistoryPage onReconcile={openInvoiceSource} hasInvoiceDraft={hasInvoiceDraft} />
          ) : state.page === 'import' ? (
            <ImportPage hasUnsavedInvoiceDraft={unsavedInvoiceDraft} />
          ) : state.page === 'all' ? (
            <DemandPage />
          ) : state.page.startsWith('branch:') ? (
            <DemandPage branch={state.page.slice(7)} />
          ) : state.page === 'rebalancing' ? (
            <RebalancingPage />
          ) : state.page === 'suppliers' ? (
            <SuppliersPage />
          ) : state.page === 'invoices' ? null : (
            <OrdersPage
              onReconcile={(orderIds) => openInvoiceSource(undefined, orderIds)}
              pendingExport={pendingOrderExport?.record ?? null}
              restoringExport={hasOrders && loadedOrderExportKey !== orderExportKey}
              exportRecoveryStored={pendingOrderExport?.stored ?? true}
              onPendingExportChange={rememberOrderExport}
            />
          )}
          {(activeInvoice || state.page === 'invoices') && (
            <div hidden={state.page !== 'invoices'}>
              <InvoicesPage
                key={`${state.workspaceId}:${activeInvoice?.sequence ?? 0}`}
                initialOrderIds={activeInvoice?.orderIds ?? []}
                initialSourceId={activeInvoice?.sourceId}
                onDirtyChange={markInvoiceDirty}
                onDraftSelection={rememberInvoiceSelection}
                active={state.page === 'invoices'}
                initialHistory={!state.minMax && Boolean(sharedSession?.document.workspace)}
              />
            </div>
          )}
        </div>

        {invoiceExit && (
          <Dialog
            title={invoiceExit.kind === 'source' ? 'Открыть другой источник сверки?'
              : invoiceExit.kind === 'basis' ? 'Сменить версию заказов?' : 'Выйти из сверки счёта?'}
            onClose={() => setInvoiceExit(null)}
            actions={
              <>
                <Button className="secondary" onClick={() => setInvoiceExit(null)}>Остаться</Button>
                <Button onClick={() => {
                  setInvoiceExit(null);
                  invoiceExit.run();
                }}>
                  {invoiceExit.kind === 'source' ? 'Открыть источник'
                    : invoiceExit.kind === 'basis' ? 'Сменить версию' : 'Выйти из сверки'}
                </Button>
              </>
            }
          >
            <p>{invoiceExit.kind === 'source'
              ? 'Новый источник заменит выбранные заказы, счета и ручные правки в черновике.'
              : invoiceExit.kind === 'basis'
                ? 'Сверка откроется по последней выгрузке, если она есть. Счета и ручные правки текущего черновика будут сброшены.'
                : 'Черновик сверки сохранится в открытом приложении до смены рабочего сеанса или источника сверки.'}</p>
          </Dialog>
        )}
        {state.toast && <AppToast message={state.toast} />}
      </div>
      </DialogNotice.Provider>
    </StoreContext.Provider>
  );
}
