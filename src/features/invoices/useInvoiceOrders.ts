import { useEffect, useMemo, useState } from 'react';
import { derive } from '../../app/selectors';
import { useStore } from '../../app/appStore';
import {
  InvoiceOrdersPausedError, InvoiceSourceChangedError, selectArchivedInvoiceOrders, selectInvoiceOrders, transfersBeingSaved,
  type InvoiceOrder, type InvoiceOrderBasis,
} from '../../app/invoiceOrders';
import { attachSupplierCatalog } from '../../app/catalogSession';
import { stateFromWorkspace } from '../../app/workspaceSession';
import { loadSupplierCatalog } from '../../persistence/supplierCatalog';
import { activeTransferPosting, ordersNeedRecalculation, postingStatusMessage, postingMessage, recalculateMessage } from '../../domain/transferPosting';
import type { WorkspaceMetadata } from '../../domain/workspace';
import { listWorkspaces, loadActiveWorkspace, loadWorkspace, readActiveWorkspaceRevision } from '../../persistence/workspaces';

type ArchiveOrders =
  | { id: string; orders: InvoiceOrder[]; skuCodes: readonly string[]; pendingRecalculation: boolean; error?: never }
  | { id: string; orders?: never; skuCodes?: never; pendingRecalculation?: never; error: string };

type CheckOrders = (orders: readonly InvoiceOrder[], skuCodes: readonly string[]) => boolean;

const noOrders: readonly InvoiceOrder[] = [];
const noSkuCodes: readonly string[] = [];

export function useInvoiceOrders(
  initialSourceId?: string,
  orderBasis: InvoiceOrderBasis | ((sourceId: string) => InvoiceOrderBasis) = 'preferred',
) {
  const { state, shared } = useStore();
  const [archiveId, setArchiveId] = useState<string | null>(() =>
    initialSourceId && initialSourceId !== state.workspaceId ? initialSourceId : null,
  );
  const [history, setHistory] = useState<WorkspaceMetadata[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [archive, setArchive] = useState<ArchiveOrders | null>(null);
  const currentId = state.workspaceId;
  const currentRevision = state.workspaceRevision;
  const posting = activeTransferPosting(state.rebalance);
  const sourceId = archiveId ?? currentId;
  const basis = typeof orderBasis === 'function' ? orderBasis(sourceId) : orderBasis;

  useEffect(() => {
    let current = true;
    void listWorkspaces()
      .then((workspaces) => {
        if (current) {
          setHistory(workspaces);
          setHistoryError('');
        }
      })
      .catch(() => {
        if (current) setHistoryError('Не удалось загрузить историю сеансов.');
      });
    return () => { current = false; };
  }, [currentId]);

  useEffect(() => {
    if (!archiveId) return;
    let current = true;
    setArchive(null);
    void loadWorkspace(archiveId)
      .then((workspace) => {
        if (!workspace) throw new Error('Сеанс не найден');
        const archivedState = stateFromWorkspace(workspace);
        const orders = selectArchivedInvoiceOrders(archivedState, state.catalog);
        const skuCodes = archivedState.minMax?.skus.map(({ code }) => code) ?? noSkuCodes;
        if (current) setArchive({
          id: archiveId, orders, skuCodes,
          pendingRecalculation: ordersNeedRecalculation(archivedState.rebalance),
        });
      })
      .catch(() => {
        if (current) setArchive({ id: archiveId, error: 'Не удалось открыть заказы этого сеанса. Выберите другой сеанс.' });
      });
    return () => { current = false; };
  }, [archiveId, state.catalog]);

  const currentOrders = useMemo(() => selectInvoiceOrders(state, basis), [state, basis]);
  const currentSkuCodes = useMemo(() => state.minMax?.skus.map(({ code }) => code) ?? noSkuCodes, [state.minMax]);
  const selectedArchive = archive?.id === archiveId ? archive : null;

  return {
    currentDemand: derive(state).purchaseDemand,
    sources: [
      { id: currentId, label: ['Текущий сеанс', state.minMaxFileName].filter(Boolean).join(' · ') },
      ...history.filter((item) => item.workspaceId !== currentId && item.minMaxFileName)
        .map((item) => ({
          id: item.workspaceId,
          label: [item.minMaxFileName, new Date(item.updatedAt).toLocaleString('ru-RU')].join(' · '),
        })),
    ],
    sourceId,
    selectSource: (id: string) => setArchiveId(id === currentId ? null : id),
    orders: archiveId ? selectedArchive?.orders ?? noOrders : currentOrders,
    historyWorkspace: { workspaceId: currentId, revision: currentRevision,
      ...(state.appBoxQuantityRevision && { appBoxQuantityRevision: state.appBoxQuantityRevision }),
    },
    historyBlocked: posting ? postingStatusMessage(posting) : shared?.actionBlocked || undefined,
    historyReadOnly: shared?.editable === false || shared?.sessionEditable === false,
    transferSaving: !archiveId && transfersBeingSaved(state.rebalance),
    pendingRecalculation: archiveId
      ? selectedArchive?.pendingRecalculation ?? false
      : ordersNeedRecalculation(state.rebalance),
    skuCodes: archiveId ? selectedArchive?.skuCodes ?? noSkuCodes : currentSkuCodes,
    loading: Boolean(archiveId && !selectedArchive),
    error: selectedArchive?.error ?? '',
    historyError,
    verifySource: async (check?: true | CheckOrders) => {
      if (state.catalog && (await loadSupplierCatalog())?.revision !== state.catalog.revision) {
        throw new InvoiceSourceChangedError('Справочник изменился. Обновите страницу и повторите сверку.');
      }
      if (archiveId && check !== true) return;
      shared?.checkAction?.();
      const active = await readActiveWorkspaceRevision();
      shared?.checkAction?.();
      if (active?.workspaceId === currentId) {
        if (active.revision === currentRevision &&
          (active.appBoxQuantityRevision ?? 0) === (state.appBoxQuantityRevision ?? 0)) return;
        if (typeof check === 'function') {
          const latest = await loadActiveWorkspace();
          if (latest?.workspaceId === currentId) {
            const fresh = attachSupplierCatalog(stateFromWorkspace(latest), state.catalog);
            const orders = selectInvoiceOrders(fresh, basis);
            const skuCodes = fresh.minMax?.skus.map(({ code }) => code) ?? noSkuCodes;
            if (check(orders, skuCodes)) return;
            if (transfersBeingSaved(fresh.rebalance)) throw new InvoiceOrdersPausedError(postingMessage);
            if (ordersNeedRecalculation(fresh.rebalance)) throw new InvoiceOrdersPausedError(recalculateMessage);
          }
        }
      }
      throw new InvoiceSourceChangedError('Сеанс изменился. Обновите страницу и выберите заказы заново.');
    },
  };
}
