import { WorkspaceConflictError } from '../../domain/workspace';
import { activeTransferPosting, ordersNeedRecalculation, unappliedTransferMessage } from '../../domain/transferPosting';
import { moneySum } from '../../domain/money';
import { VirtualTable } from '../../components/VirtualTable';
import { productColumns } from '../../components/productColumns';
import { useMemo, useRef, useState } from 'react';
import { useDurableDraft } from '../../app/useDurableDraft';
import { useStore, type AppState, type WorkspaceRebaseCheck } from '../../app/appStore';
import { purchasingWithPostedTransfers } from '../../app/selectors';
import { useDerivedState } from '../../app/useDerivedState';
import { hasIncompatibleTransferQuantities } from '../../app/quantityPolicies';
import {
  createProposal,
  prepareAcceptedChange,
  prepareTransferQuantityEdit,
  prepareTransferSelection,
  transferQuantitiesMatch,
  validateTransferRestoration,
} from '../../app/rebalanceActions';
import {
  ALGORITHM_VERSION,
  acceptedEconomicDiagnostics,
  branchParticipationFingerprint,
  rebalanceConfigFingerprint,
} from '../../domain/rebalancing';
import { describeTransferQuantity } from '../../domain/rebalancing/manualTransferQuantity';
import { Alert, Button, MetricCard } from '../../components/ui';
import { BrandIcon } from '../../components/BrandIcon';
import { ConditionsPanel } from './ConditionsPanel';
import { applyTransferCondition } from '../../domain/rebalancing/transferConditions';
import { RoutesMatrix } from './RoutesMatrix';
import { ResultsTable } from './ResultsTable';
import { AcceptedTransfersView } from './AcceptedTransfersView';
import {
  buildAcceptedDocuments,
  emptyAcceptedFilters,
} from './acceptedTransfersViewModel';
import { buildRebalancingWorkbook } from '../../export/rebalancingWorkbook';
import { readActiveWorkspaceRevision } from '../../persistence/workspaces';
import {
  save as download,
  downloadTransferCsv,
  downloadAcceptedTransfersCsv,
  downloadAcceptedTransfersWorkbook,
} from '../../export/download';
import { AcceptTransfersDialog } from './AcceptTransfersDialog';
import {
  buildTransferDocuments,
  summarizeTransferDocuments,
} from './transferDocuments';
import { fmtQty, money } from '../demand/DemandPage';
import { OrderRecalculationButton } from '../orders/OrderRecalculationButton';
import { SkippedRebalanceList } from './SkippedRebalanceList';
import {
  buildFullCoverageSummary,
  type CoverageTotals,
} from './skippedRebalance';
function CoverageValue({ summary }: { summary: CoverageTotals }) {
  return (
    <>
      {summary.byUnit.length
        ? summary.byUnit.map((v) => (
            <span className="coverage-quantity" key={v.unit ?? v.skuCode}>
              {fmtQty(v.qty)} {v.unit ?? `(${v.skuCode}, единица не задана)`}
            </span>
          ))
        : '0'}
      <small>
        {summary.amount === null
          ? `Сумма неизвестна · без цены: ${summary.missingPriceSkuCount} SKU`
          : money(summary.amount)}
      </small>
    </>
  );
}
const messages: Record<string, string> = {
  STALE_PROPOSAL:
    'Условия или снимок изменились. Рассчитайте предложения заново. Принятые перемещения сохранены.',
  REVISION_CONFLICT: 'Решения изменились. Откройте подтверждение заново.',
  INVALID_TRANSFER_BATCH:
    'Проверьте количество, исходные данные и участие подразделений.',
  INVALID_TRANSFER_QUANTITY: 'Введите целое количество больше нуля.',
  TRANSFER_STOCK_RESERVED:
    'Свободного остатка донора не хватает. Проверьте количества по другим направлениям этого товара.',
  TRANSFER_ROUTE_UNAVAILABLE: 'Направление запрещено в текущих настройках маршрутов.',
};
export const rebalanceMessage = (e: unknown) =>
  e instanceof Error
    ? (messages[e.message] ?? e.message)
    : 'Не удалось выполнить действие';
const staleExportMessage =
  'Рабочий сеанс изменился. Обновите страницу и повторите выгрузку перемещений.';
class StaleRebalanceExportError extends Error {}

const REBALANCE_TABS = ['routes', 'conditions', 'results', 'accepted'] as const;
const REBALANCE_TAB_ICONS = {
  routes: 'pin',
  conditions: 'sliders',
  results: 'swap',
  accepted: 'check',
} as const;
export function RebalancingPage() {
  const store = useStore(),
    { state, set } = store,
    saving = store.saving || Boolean(store.shared?.actionBlocked),
    d = useDerivedState(state),
    r = state.rebalance;
  const policies = d.quantityPolicies;
  const skuByCode = useMemo(
    () => new Map((state.minMax?.skus ?? []).map((s) => [s.code, s])),
    [state.minMax?.skus],
  );
  const branchNames = useMemo(
    () => new Map(r.registry.map((branch) => [branch.id, branch.name])),
    [r.registry],
  );
  const tab = r.tab === 'priorities' ? 'routes' : r.tab;
  const [showSkipped, setShowSkipped] = useState(false);
  const [acceptanceCompleted, setAcceptanceCompleted] = useState(0);
  const posting = Boolean(activeTransferPosting(r));
  const pendingOrders = ordersNeedRecalculation(r);
  const transferStatus = useRef<HTMLElement>(null);
  const onlyNewAcceptances = useMemo(() => {
    if (!pendingOrders) return false;
    const applied = r.ordersApplied?.transfers ?? [];
    if (r.accepted.length <= applied.length) return false;
    const acceptedIds = new Set(r.accepted.map(({ transferId }) => transferId));
    return applied.every(({ transferId }) => acceptedIds.has(transferId));
  }, [pendingOrders, r.accepted, r.ordersApplied?.transfers]);
  const coordinator = store.shared;
  const readOnly = coordinator?.sessionEditable === false || coordinator?.editable === false;
  const acceptedDiagnostics = useMemo(() => d.snapshot && r.accepted.length
    ? acceptedEconomicDiagnostics(d.snapshot.snapshot, r.accepted)
    : [], [d.snapshot, r.accepted]);
  const coverage = useMemo(
    () =>
      buildFullCoverageSummary({
        proposal: r.proposal,
        accepted: r.accepted,
        rejectedLineIds: r.rejectedLineIds,
        policies,
        skus: state.minMax?.skus ?? [],
      }),
    [r.proposal, r.accepted, r.rejectedLineIds, policies, state.minMax?.skus],
  );
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<{
    kind: 'accept' | 'revoke';
    ids: string[];
    hiddenLines: number;
    expectedRevision: number;
    workspaceRevision: number;
    workspaceId: string;
    runId: string | undefined;
    snapshotId: string;
    expectedQuantities: Map<string, number>;
  } | null>(null);
  async function save(update: (s: AppState) => Partial<AppState>, rebase?: WorkspaceRebaseCheck) {
    const guarded = (s: AppState) => {
      if (s.workspaceId !== state.workspaceId)
        throw new Error('REVISION_CONFLICT');
      return update(s);
    };
    if (store.commit) await store.commit(guarded, rebase);
    else set(guarded);
  }
  const edit = (update: Partial<typeof r>) =>
    set((s) => ({ rebalance: { ...s.rebalance, ...update } }));
  const [configDraft, config] = useDurableDraft(
    r.config,
    state.workspaceId,
    (value) => save((s) => ({ rebalance: { ...s.rebalance, config: value } })),
  );
  const changeTransferCondition = store.shared?.changeTransferCondition;
  const [registryDraft, changeRegistry] = useDurableDraft(
    r.registry,
    state.workspaceId,
    (registry) => save((s) => ({ rebalance: { ...s.rebalance, registry } })),
  );
  const persistedFilters = useMemo(
    () => ({ query: r.query, resultScope: r.resultScope ?? {} }),
    [r.query, r.resultScope],
  );
  const [filters, changeFilters] = useDurableDraft(
    persistedFilters,
    state.workspaceId,
    (value) => save((s) => ({ rebalance: { ...s.rebalance, ...value } })),
  );
  const [acceptedFilters, changeAcceptedFilters] = useDurableDraft(
    r.acceptedFilters ?? emptyAcceptedFilters,
    state.workspaceId,
    (value) =>
      save((s) => ({ rebalance: { ...s.rebalance, acceptedFilters: value } })),
  );
  const acceptedDocuments = useMemo(
    () =>
      buildAcceptedDocuments({
        accepted: r.accepted,
        registry: r.registry,
        policies,
        skus: state.minMax?.skus ?? [],
        snapshot: d.snapshot?.snapshot ?? null,
      }),
    [
      r.accepted,
      r.registry,
      policies,
      state.minMax?.skus,
      d.snapshot?.snapshot,
    ],
  );
  const persistedDecisions = useMemo(
    () => ({
      selectedLineIds: r.selectedLineIds,
      rejectedLineIds: r.rejectedLineIds,
    }),
    [r.selectedLineIds, r.rejectedLineIds],
  );
  const [decisions, changeDecisions] = useDurableDraft(
    persistedDecisions,
    JSON.stringify([state.workspaceId, r.proposal?.runId]),
    (value) => save((s) => {
      if (s.rebalance.proposal?.runId !== r.proposal?.runId)
        throw new Error('STALE_PROPOSAL');
      const nextRejected = new Set(value.rejectedLineIds);
      for (const id of s.rebalance.rejectedLineIds) {
        if (!nextRejected.has(id)) validateTransferRestoration(s, id, value.rejectedLineIds);
      }
      return { rebalance: { ...s.rebalance, ...value } };
    }),
  );
  const selectionWrite = useRef<{
    batch: { workspaceId: string; runId: string | undefined; changes: Map<string, boolean> };
    saved: Promise<void>;
  } | null>(null);
  function changeSelection(selectedLineIds: string[]) {
    const runId = r.proposal?.runId;
    const before = new Set(decisions.selectedLineIds);
    const after = new Set(selectedLineIds);
    const changes = new Map<string, boolean>();
    for (const id of before) if (!after.has(id)) changes.set(id, false);
    for (const id of after) if (!before.has(id)) changes.set(id, true);
    if (!changes.size) return;
    void changeDecisions({ ...decisions, selectedLineIds }, () => {
      const queued = selectionWrite.current;
      if (queued?.batch.workspaceId === state.workspaceId && queued.batch.runId === runId) {
        for (const [id, on] of changes) queued.batch.changes.set(id, on);
        return queued.saved;
      }
      const batch = { workspaceId: state.workspaceId, runId, changes };
      let started = false;
      const clearBatch = () => {
        if (selectionWrite.current?.batch === batch) selectionWrite.current = null;
      };
      const saved = save((current) => {
        started = true;
        clearBatch();
        return prepareTransferSelection(current, runId, batch.changes);
      }, (_before, latest) => {
        if (latest.rebalance.proposal?.runId !== runId) throw new Error('STALE_PROPOSAL');
      });
      if (!started) {
        selectionWrite.current = { batch, saved };
        void saved.then(clearBatch, clearBatch);
      }
      return saved;
    }).catch((cause: unknown) => setError(rebalanceMessage(cause)));
  }
  const totals = useMemo(
    () =>
      summarizeTransferDocuments(
        buildTransferDocuments({
          proposal: r.proposal,
          accepted: r.accepted,
          rejected: decisions.rejectedLineIds,
          selected: [],
          registry: r.registry,
          skus: state.minMax?.skus ?? [],
          policies: [],
          snapshot: null,
          query: '',
          scope: {},
        }),
      ),
    [
      r.proposal,
      r.accepted,
      r.registry,
      decisions.rejectedLineIds,
      state.minMax?.skus,
    ],
  );
  const issues = useMemo(() => [
    ...(d.snapshot?.issues ?? []),
    ...(r.proposal?.exclusions.filter((i) => !i.code.startsWith('ACCEPTED_')) ??
      []),
    ...acceptedDiagnostics,
  ].sort((left, right) => d.compareSku(left.skuCode ?? '', right.skuCode ?? '')),
  [d.snapshot, d.compareSku, r.proposal?.exclusions, acceptedDiagnostics]);
  const limitedSkuCount = r.proposal?.exclusions.filter(
    (issue) => issue.code === 'TRANSFER_SEARCH_LIMIT',
  ).length ?? 0;
  const stale = Boolean(
    r.proposal &&
      (r.proposal.algorithmVersion !== ALGORITHM_VERSION ||
        hasIncompatibleTransferQuantities(
          r.proposal.transfers,
          d.snapshot?.issues ?? [],
        ) ||
        r.proposal.participationFingerprint !==
          branchParticipationFingerprint(registryDraft) ||
        r.proposal.snapshotId !== state.snapshotId),
  );
  const searchConditionsChanged = Boolean(
    !stale && r.proposal &&
    r.proposal.configFingerprint !== rebalanceConfigFingerprint(configDraft),
  );
  const quantityDetails = (id: string, qty?: number) => {
    if (!r.proposal || !d.snapshot) return null;
    return describeTransferQuantity({
      snapshot: d.snapshot.snapshot,
      proposal: r.proposal,
      accepted: r.accepted,
      rejectedLineIds: decisions.rejectedLineIds,
      config: configDraft,
    }, id, qty);
  };
  async function editQuantity(id: string, qty: number) {
    setError('');
    try {
      await save((s) => {
        if (s.rebalance.proposal?.runId !== r.proposal?.runId)
          throw new Error('STALE_PROPOSAL');
        return prepareTransferQuantityEdit(s, id, qty);
      });
    } catch (error) {
      throw new Error(rebalanceMessage(error));
    }
  }
  function toggleRejection(id: string) {
    selectionWrite.current = null;
    setError('');
    const rejectedLineIds = decisions.rejectedLineIds.includes(id)
      ? decisions.rejectedLineIds.filter((value) => value !== id)
      : [...decisions.rejectedLineIds, id];
    void changeDecisions({
      rejectedLineIds,
      selectedLineIds: decisions.selectedLineIds.filter((value) => value !== id),
    }).catch((error: unknown) => setError(rebalanceMessage(error)));
  }
  function open(kind: 'accept' | 'revoke', ids: string[], hiddenLines = 0) {
    if (busy || posting || readOnly) return;
    setError('');
    const show = (current: AppState, requireSavedSelection = false) => {
      if (
        current.workspaceId !== state.workspaceId ||
        current.snapshotId !== state.snapshotId ||
        current.rebalance.proposal?.runId !== r.proposal?.runId
      )
        throw new Error('STALE_PROPOSAL');
      const chosen =
        kind === 'accept'
          ? ids.filter((id) => !current.rebalance.rejectedLineIds.includes(id))
          : ids;
      if (
        kind === 'accept' &&
        (!chosen.length ||
          (requireSavedSelection &&
            chosen.some(
              (id) => !current.rebalance.selectedLineIds.includes(id),
            )))
      )
        throw new Error(
          'Выбор не сохранён. Отметьте позиции повторно и попробуйте принять их ещё раз.',
        );
      const selected = new Set(chosen);
      const expectedQuantities = new Map<string, number>();
      if (kind === 'accept') {
        for (const line of current.rebalance.proposal?.transfers ?? []) {
          if (selected.has(line.sourceLineId)) expectedQuantities.set(line.sourceLineId, line.qty);
        }
      }
      setConfirmation({
        kind,
        ids: chosen,
        hiddenLines,
        expectedRevision: current.rebalance.acceptedRevision,
        workspaceRevision: current.workspaceRevision,
        workspaceId: current.workspaceId,
        runId: current.rebalance.proposal?.runId,
        snapshotId: current.snapshotId,
        expectedQuantities,
      });
    };
    if (saving) {
      setBusy(true);
      void (async () => {
        try {
          let current = state;
          await save((s) => {
            current = s;
            return {};
          });
          show(current, true);
        } catch (e) {
          setError(rebalanceMessage(e));
        } finally {
          setBusy(false);
        }
      })();
      return;
    }
    try {
      show(state);
    } catch (e) {
      setError(rebalanceMessage(e));
    }
  }
  const confirmationCurrent = confirmation?.workspaceRevision === state.workspaceRevision &&
    confirmation?.snapshotId === state.snapshotId && confirmation?.workspaceId === state.workspaceId &&
    transferQuantitiesMatch(state, confirmation.expectedQuantities);
  const confirmationSummary = useMemo(() => {
    if (!confirmation) return undefined;
    const ids = new Set(confirmation.ids);
    const chosen = buildTransferDocuments({
      proposal: r.proposal,
      accepted: r.accepted,
      registry: r.registry,
      policies,
      skus: state.minMax?.skus ?? [],
      snapshot: d.snapshot?.snapshot ?? null,
      selected: [],
      rejected: r.rejectedLineIds,
      query: '',
      scope: {},
    }).flatMap((doc) =>
      doc.lines
        .filter((line) =>
          confirmation.kind === 'accept'
            ? line.decision === 'PROPOSED' && ids.has(line.sourceLineId)
            : line.decision === 'ACCEPTED' && ids.has(line.transferId ?? ''),
        )
        .map((line) => ({
          ...line,
          donor: doc.fromName,
          recipient: doc.toName,
        })),
    );
    const missingPriceLineCount = chosen.filter(
      (line) => line.amount === null,
    ).length;
    const amount = moneySum(chosen.map((line) => line.amount ?? 0));
    return {
      donor: [...new Set(chosen.map((line) => line.donor))].join(', '),
      recipients: [...new Set(chosen.map((line) => line.recipient))],
      skuCount: new Set(chosen.map((line) => line.skuCode)).size,
      amount: missingPriceLineCount || !Number.isFinite(amount) ? null : amount,
      missingPriceLineCount,
    };
  }, [
    confirmation,
    r.proposal,
    r.accepted,
    r.registry,
    r.rejectedLineIds,
    policies,
    state.minMax?.skus,
    d.snapshot,
  ]);
  async function confirm() {
    if (!confirmation || busy || posting || saving || readOnly || !confirmationCurrent) return;
    setBusy(true);
    setError('');
    try {
      const post = (s: AppState) => {
        if (
          s.workspaceId !== confirmation.workspaceId ||
          s.snapshotId !== confirmation.snapshotId ||
          s.rebalance.proposal?.runId !== confirmation.runId
        )
          throw new Error('REVISION_CONFLICT');
        const { patch } = prepareAcceptedChange(s, confirmation);
        return {
          ...patch,
          toast: confirmation.kind === 'accept' ? 'Перемещения приняты.' : 'Принятие отменено.',
        };
      };
      if (store.postTransfers) await store.postTransfers(confirmation.workspaceRevision, post);
      else await save((s) => {
        if (s.workspaceRevision !== confirmation.workspaceRevision)
          throw new Error('REVISION_CONFLICT');
        return post(s);
      });
      setConfirmation(null);
      if (confirmation.kind === 'accept') setAcceptanceCompleted((n) => n + 1);
    } catch (e) {
      setError(rebalanceMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function calculate() {
    if (busy || saving) return;
    setShowSkipped(false);
    setBusy(true);
    setError('');
    try {
      await save((s) => ({
        rebalance: {
          ...s.rebalance,
          proposal: createProposal(s),
          selectedLineIds: [],
          rejectedLineIds: [],
          tab: 'results',
        },
      }));
    } catch (e) {
      setError(rebalanceMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function verifyExportRevision(): Promise<void> {
    if (!store.commit) return;
    store.shared?.checkAction?.();
    const active = await readActiveWorkspaceRevision();
    store.shared?.checkAction?.();
    if (
      active?.workspaceId !== state.workspaceId ||
      active.revision !== state.workspaceRevision ||
      (active.appBoxQuantityRevision ?? 0) !== (state.appBoxQuantityRevision ?? 0)
    ) {
      throw new StaleRebalanceExportError(staleExportMessage);
    }
  }

  async function runExport(action: () => Promise<void>, fallback: string) {
    if (busy || saving) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof StaleRebalanceExportError || e instanceof WorkspaceConflictError ? e.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  function excel() {
    if (!d.snapshot) return;
    const snapshot = d.snapshot;
    void runExport(async () => {
      const buffer = await buildRebalancingWorkbook({
        snapshot: snapshot.snapshot,
        config: r.config,
        proposal: r.proposal,
        accepted: r.accepted,
        purchaseDemand: pendingOrders ? purchasingWithPostedTransfers(state, d.originalDemand) : d.purchaseDemand,
        issues: snapshot.issues,
        workspaceId: state.workspaceId,
        exportedAt: new Date().toISOString(),
        selectedLineIds: r.selectedLineIds,
        rejectedLineIds: r.rejectedLineIds,
      });
      await verifyExportRevision();
      download(
        new Blob([buffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
        `Перемещения_${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
    }, 'Не удалось выгрузить Excel перемещений. Повторите выгрузку.');
  }

  function csv(documentId: string) {
    void runExport(async () => {
      const doc = buildTransferDocuments({
        proposal: r.proposal,
        accepted: r.accepted,
        registry: r.registry,
        policies,
        skus: state.minMax?.skus ?? [],
        snapshot: d.snapshot?.snapshot ?? null,
        selected: [],
        rejected: r.rejectedLineIds,
        query: '',
        scope: {},
      }).find((doc) => doc.id === documentId);
      if (!doc) throw new Error('В направлении нет принятых позиций.');
      await verifyExportRevision();
      downloadTransferCsv(doc);
      set({
        toast: `CSV перемещения ${doc.fromName} → ${doc.toName} сформирован.`,
      });
    }, 'Не удалось скачать CSV перемещения. Повторите выгрузку.');
  }

  function acceptedCsv(ids: string[]) {
    void runExport(async () => {
      const selected = new Set(ids);
      const docs = acceptedDocuments.filter((doc) => selected.has(doc.id));
      if (docs.length !== selected.size)
        throw new Error('Состав принятых перемещений изменился. Повторите выбор.');
      await verifyExportRevision();
      downloadAcceptedTransfersCsv(docs);
      set({
        toast: `CSV принятых перемещений сформирован · направлений: ${docs.length}.`,
      });
    }, 'Не удалось скачать CSV принятых перемещений. Повторите выгрузку.');
  }
  function acceptedWorkbook(ids: string[]) {
    void runExport(async () => {
      const selected = new Set(ids);
      const docs = acceptedDocuments.filter((doc) => selected.has(doc.id));
      if (!docs.length || docs.length !== selected.size)
        throw new Error('Состав принятых перемещений изменился. Повторите выбор.');
      await downloadAcceptedTransfersWorkbook(docs, verifyExportRevision);
      set({
        toast: `Excel принятых перемещений сформирован · направлений: ${docs.length}.`,
      });
    }, 'Не удалось скачать Excel принятых перемещений. Повторите выгрузку.');
  }
  return (
    <main
      className={
        tab === 'accepted'
          ? 'rebalancing-page rebalancing-accepted'
          : 'rebalancing-page'
      }
    >
      <div
        role="tablist"
        aria-label="Перемещения"
        className="workspace-tabs"
      >
        {REBALANCE_TABS.map((tab) => (
          <button
            key={tab}
            role="tab"
            id={`rebalance-tab-${tab}`}
            aria-selected={(r.tab === 'priorities' ? 'routes' : r.tab) === tab}
            aria-controls="rebalance-panel"
            onKeyDown={(e) => {
              const tabs = REBALANCE_TABS;
              const i = tabs.indexOf(tab);
              const target =
                e.key === 'ArrowRight'
                  ? tabs[(i + 1) % tabs.length]
                  : e.key === 'ArrowLeft'
                    ? tabs[(i + tabs.length - 1) % tabs.length]
                    : e.key === 'Home'
                      ? tabs[0]
                      : e.key === 'End'
                        ? tabs[tabs.length - 1]
                        : null;
              if (target) {
                e.preventDefault();
                edit({ tab: target });
                document.getElementById(`rebalance-tab-${target}`)?.focus();
              }
            }}
            onClick={() => edit({ tab })}
          >
            <BrandIcon name={REBALANCE_TAB_ICONS[tab]} />
            {
              {
                routes: 'Маршруты',
                conditions: 'Условия',
                results: 'Результаты',
                accepted: 'Принятые',
              }[tab]
            }
          </button>
        ))}
      </div>
      <header className="header-actions">
        <div>
          <p className="eyebrow">Внутренние перемещения</p>
          <h1>Перемещения</h1>
          <p>
            Примите нужные строки. Когда закончите, учтите принятые перемещения в заказах.
          </p>
        </div>
        <div className="rebalance-header-actions">
          <Button
            className="secondary"
            disabled={busy || saving || !d.snapshot}
            onClick={excel}
          >
            <BrandIcon name="download" /> Excel перемещений
          </Button>
          <Button
            onClick={() => void calculate()}
            aria-busy={busy}
            disabled={busy || saving || readOnly || !d.snapshot}
          >
            <BrandIcon name="play" />{' '}
            {busy ? 'Сохранение…' : 'Рассчитать перемещения'}
          </Button>
        </div>
      </header>
      <div className="metrics coverage-metrics">
        <MetricCard
          label="Предложено к перемещению"
          icon="swap"
          tone="accent"
          value={
            r.proposal ? (
              <CoverageValue summary={coverage.pending} />
            ) : (
              'Нет расчёта'
            )
          }
          note="Весь план · черновик · цены MIN/MAX"
        />
        <MetricCard
          label="Не распределено"
          icon="warning"
          tone={coverage.skipped.skuCount > 0 || (r.proposal && r.proposal.algorithmVersion !== ALGORITHM_VERSION) ? 'warning' : 'neutral'}
          value={
            <>
              {r.proposal?.algorithmVersion === ALGORITHM_VERSION ? (
                <CoverageValue summary={coverage.skipped} />
              ) : r.proposal ? (
                'Нужен пересчёт'
              ) : (
                'Нет расчёта'
              )}
              {r.proposal?.algorithmVersion === ALGORITHM_VERSION &&
                coverage.skipped.skuCount > 0 && !(tab === 'results' && showSkipped) && (
                <button className="link" disabled={busy} onClick={() => {
                  setShowSkipped(true);
                  edit({ tab: 'results' });
                }}>
                  Показать список
                </button>
              )}
            </>
          }
          note={`${coverage.skipped.skuCount} SKU · остаток после предложений`}
        />
        <MetricCard
          label="Принято на сумму"
          icon="check"
          tone="success"
          value={
            totals.acceptedAmount === null
              ? 'Сумма неизвестна'
              : money(totals.acceptedAmount)
          }
          note={`Весь план · ${totals.acceptedCount} из ${totals.activeCount} активных строк · выбрано ${decisions.selectedLineIds.length}`}
        />
      </div>
      {error && !confirmation && <Alert tone="danger">{error}</Alert>}
      {(pendingOrders || r.ordersApplied?.at) && (
        <section
          className={`order-transfer-status${pendingOrders ? ' has-updates' : ''}`}
          aria-label="Перемещения в заказах"
        >
          <strong ref={transferStatus} role="status" tabIndex={-1}>{pendingOrders
            ? unappliedTransferMessage
            : 'Все изменения перемещений учтены'}</strong>
          {pendingOrders && (
            <OrderRecalculationButton
              key={state.workspaceId}
              label={onlyNewAcceptances ? 'Учесть принятые в заказах' : 'Учесть изменения в заказах'}
              disabled={busy || Boolean(confirmation)}
              onApplied={() => transferStatus.current?.focus({ preventScroll: true })}
            />
          )}
        </section>
      )}
      {stale && (
        <Alert tone="warning">
          Предложения устарели после изменения условий. Выполните новый расчёт.
          Принятые перемещения сохраняются.
        </Alert>
      )}
      {searchConditionsChanged && tab === 'results' && (
        <Alert tone="warning">
          Настройки изменились. Можно обработать найденные строки на разрешённых маршрутах или выполнить новый расчёт.
        </Alert>
      )}
      {limitedSkuCount > 0 && !stale && (
        <Alert tone="warning">
          Достигнут лимит поиска для {limitedSkuCount} SKU. Для этих позиций
          показан лучший из проверенных допустимых планов. Коды товаров
          указаны в исключениях.
        </Alert>
      )}
      <div
        role="tabpanel"
        id="rebalance-panel"
        aria-labelledby={`rebalance-tab-${tab}`}
      >
        <fieldset className="workspace-controls" disabled={busy || ((posting || readOnly) && (tab === 'routes' || tab === 'conditions'))}>
          {tab === 'routes' && (
            <RoutesMatrix
              registry={registryDraft}
              onRegistryChange={changeRegistry}
              value={configDraft.routeConfig}
              onChange={(routeConfig) =>
                config({ ...configDraft, routeConfig })
              }
            />
          )}
          {tab === 'conditions' && (
            <ConditionsPanel config={configDraft} onChange={config}
              {...(changeTransferCondition && {
                onConditionChange: (change) => config(applyTransferCondition(configDraft, change), () => changeTransferCondition(change)),
              })}
            />
          )}
          {tab === 'accepted' && (
            <AcceptedTransfersView
              key={state.workspaceId}
              documents={acceptedDocuments}
              filters={acceptedFilters}
              onFilters={changeAcceptedFilters}
              onRevoke={readOnly ? undefined : (ids, hiddenLines) => open('revoke', ids, hiddenLines)}
              busy={busy || posting}
              saving={Boolean(saving)}
              error={confirmation ? '' : error}
              onExport={acceptedWorkbook}
              onExportCsv={acceptedCsv}
            />
          )}
          {tab === 'results' && (
            <>
              {showSkipped ? (
                <SkippedRebalanceList
                  proposal={r.proposal}
                  registry={r.registry}
                  policies={policies}
                  skus={state.minMax?.skus ?? []}
                  stale={stale}
                  onBack={() => setShowSkipped(false)}
                  onRoutes={() => {
                    setShowSkipped(false);
                    edit({ tab: 'routes' });
                  }}
                />
              ) : (
                <>
                  <ResultsTable
                    acceptanceCompleted={acceptanceCompleted}
                    key={`${state.workspaceId}:${state.snapshotId}`}
                    proposal={r.proposal}
                    accepted={r.accepted}
                    selected={decisions.selectedLineIds}
                    rejected={decisions.rejectedLineIds}
                    registry={r.registry}
                    policies={policies}
                    skus={state.minMax?.skus ?? []}
                    snapshot={d.snapshot?.snapshot ?? null}
                    query={filters.query}
                    scope={filters.resultScope}
                    onQuery={(query) =>
                      changeFilters({
                        query,
                        resultScope: filters.resultScope.branchId
                          ? { branchId: filters.resultScope.branchId }
                          : {},
                      })
                    }
                    onClearScope={() =>
                      changeFilters({ query: '', resultScope: {} })
                    }
                    onSelection={changeSelection}
                    onReject={toggleRejection}
                    onRevoke={(id) => open('revoke', [id])}
                    onRevokeMany={(ids) => open('revoke', ids)}
                    onAccept={(ids, hiddenLines) => open('accept', ids, hiddenLines)}
                    onExport={csv}
                    onExportWorkbook={(id) => acceptedWorkbook([id])}
                    onEditQuantity={editQuantity}
                    quantityDetails={quantityDetails}
                    stale={stale}
                    busy={busy || posting}
                    readOnly={readOnly}
                    acceptingDisabled={Boolean(saving)}
                    error={confirmation ? '' : error}
                  />
                </>
              )}
              {issues.length > 0 && (
                <details className="panel">
                  <summary>
                    Исключения и проверки данных · {issues.length}
                  </summary>
                  <VirtualTable
                    rows={issues.map((issue, rowId) => ({ ...issue, rowId }))}
                    getRowKey={(i) => String(i.rowId)}
                    columns={[
                      ...productColumns<
                        (typeof issues)[number] & { rowId: number }
                      >((i) => ({
                        code: i.skuCode ?? '—',
                        article:
                          skuByCode.get(i.skuCode ?? '')?.article ?? null,
                        name:
                          skuByCode.get(i.skuCode ?? '')?.name ??
                          'Общая проверка',
                      })),
                      {
                        key: 'branch',
                        header: 'Подразделение / направление',
                        width: '230px',
                        render: (i) =>
                          i.fromBranchId && i.toBranchId
                            ? `${branchNames.get(i.fromBranchId) ?? i.fromBranchId} → ${branchNames.get(i.toBranchId) ?? i.toBranchId}`
                            : i.branchId
                              ? (branchNames.get(i.branchId) ?? i.branchId)
                              : '—',
                      },
                      {
                        key: 'reason',
                        header: 'Проверка',
                        width: 'minmax(300px,2fr)',
                        render: (i) => (
                          <div>
                            <span>{i.message}</span>
                            {i.threshold !== undefined && (
                              <small className="muted">
                                {' · '}
                                {i.amount == null
                                  ? 'Сумма неизвестна'
                                  : money(i.amount)}
                                {' · Порог: '}
                                {money(i.threshold)}
                              </small>
                            )}
                          </div>
                        ),
                      },
                    ]}
                  />
                </details>
              )}
            </>
          )}
        </fieldset>
      </div>
      {confirmation && (confirmationCurrent || busy) && (
        <AcceptTransfersDialog
          kind={confirmation.kind}
          count={confirmation.ids.length}
          hiddenLines={confirmation.hiddenLines}
          scopeSummary={confirmationSummary}
          busy={busy}
          blocked={Boolean(saving)}
          error={error}
          onConfirm={confirm}
          onClose={() => setConfirmation(null)}
        />
      )}
      {confirmation && !confirmationCurrent && !busy && (
        <Alert tone="danger">
          {error || 'Подтверждение устарело. Проверьте актуальные строки.'}{' '}
          <button className="link" onClick={() => setConfirmation(null)}>
            Закрыть подтверждение
          </button>
        </Alert>
      )}
    </main>
  );
}
