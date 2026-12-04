import { appliedTransfers } from '../../domain/transferPosting';
import { productColumns } from '../../components/productColumns';
import type { Sku } from '../../domain/types';
import { useState } from 'react';
import { useStore } from '../../app/appStore';
import { useDerivedState } from '../../app/useDerivedState';
import { Dialog } from '../../components/Dialog';
import { Button } from '../../components/ui';
import { VirtualTable } from '../../components/VirtualTable';
import {
  buildMovementSummary,
  type MovementScope,
  type MovementSummary,
} from '../../domain/rebalancing';
import { fmtQty } from '../demand/DemandPage';
import { normalizeKey } from '../../domain/normalize';
export function AcceptedMovementsPopover({
  summary,
  onOpenRebalancing,
  onClose,
  skus = [],
}: {
  summary: MovementSummary;
  skus?: Sku[];
  onOpenRebalancing: () => void;
  onClose: () => void;
}) {
  const skuMap = new Map(skus.map((s) => [s.code, s]));
  return (
    <Dialog
      size="wide"
      title="Учтённые перемещения"
      onClose={onClose}
      actions={
        <>
          <Button className="secondary" onClick={onClose}>
            Закрыть
          </Button>
          <Button onClick={onOpenRebalancing}>Открыть перемещения</Button>
        </>
      }
    >
      <p>
        Перемещений учтено в расчёте ·{' '}
        {summary.transferCount}.
      </p>
      {summary.totalsByUnit.map((t, i) => (
        <div className="movement-totals" key={i}>
          <strong>{t.unit ?? `Единица не указана · ${t.skuCode}`}</strong>
          <dl>
            <dt>Без перемещений</dt>
            <dd>{fmtQty(t.originalNeed)}</dd>
            <dt>Принятый вход</dt>
            <dd>{fmtQty(t.incomingQty)}</dd>
            <dt>Принятый выход</dt>
            <dd>{fmtQty(t.outgoingQty)}</dd>
            <dt>Текущая потребность</dt>
            <dd>
              <strong>{fmtQty(t.currentNeed)}</strong>
            </dd>
          </dl>
        </div>
      ))}
      {summary.manualOrderQty !== undefined && (
        <p className="manual-indicator">
          Ручное количество к заказу: {fmtQty(summary.manualOrderQty)}. Указано
          оператором отдельно от рассчитанной потребности.
        </p>
      )}
      <VirtualTable
        rows={summary.transfers}
        getRowKey={(t) => t.transferId}
        columns={[
          ...productColumns<(typeof summary.transfers)[number]>((t) => ({
            code: t.skuCode,
            article: skuMap.get(t.skuCode)?.article ?? null,
            name: skuMap.get(t.skuCode)?.name ?? t.skuCode,
          })),
          {
            key: 'route',
            header: 'Принятый маршрут',
            width: 'minmax(240px, 1fr)',
            render: (t) => `${t.fromName} → ${t.toName}`,
          },
          {
            key: 'qty',
            header: 'Количество',
            width: '130px',
            render: (t) => `${fmtQty(t.qty)} ${t.unit ?? 'ед. не указана'}`,
          },
        ]}
      />
      <details>
        <summary>Остаток по отчёту → прогноз</summary>
        {summary.stocks.map((l) => (
          <p key={`${l.skuCode}\0${l.branch}`}>
            {l.skuCode} · {l.branch}: {fmtQty(l.physical)} →{' '}
            {fmtQty(l.projected)}
          </p>
        ))}
      </details>
    </Dialog>
  );
}
export function MovementIndicator({
  scope,
  manualOrderQty,
  transferCount,
}: {
  scope: MovementScope;
  transferCount?: number;
  manualOrderQty?: number | undefined;
}) {
  const { state, set } = useStore(),
    d = useDerivedState(state),
    [open, setOpen] = useState(false);
  const transfers = appliedTransfers(state.rebalance);
  if (!transfers.length) return null;
  const summary =
    open || transferCount === undefined
      ? buildMovementSummary({
          purchaseDemand: d.purchaseDemand,
          acceptedTransfers: transfers,
          registry: state.rebalance.registry,
          policies: d.quantityPolicies,
          scope,
          manualOrderQty,
        })
      : null;
  const count = transferCount ?? summary?.transferCount ?? 0;
  if (!count) return null;
  return (
    <>
      <button
        className="link movement-indicator"
        aria-label={`Учтённые перемещения ${scope.skuCode ?? ''} ${
          scope.branch ?? ''
        }`.trim()}
        title={`Перемещений учтено в потребности · ${count}`}
        onClick={() => setOpen(true)}
      >
        <span className="movement-indicator-label">Перемещения</span>
        <span className="movement-indicator-count">
          ({count})
        </span>
      </button>
      {open && summary && (
        <AcceptedMovementsPopover
          summary={summary}
          skus={state.minMax?.skus ?? []}
          onClose={() => setOpen(false)}
          onOpenRebalancing={() => {
            setOpen(false);
            set((s) => {
              const branchId =
                scope.branchId ??
                s.rebalance.registry.find(
                  (branch) =>
                    scope.branch &&
                    [branch.name, ...branch.aliases].some(
                      (name) =>
                        normalizeKey(name) === normalizeKey(scope.branch!),
                    ),
                )?.id;
              return {
                page: 'rebalancing',
                rebalance: {
                  ...s.rebalance,
                  tab: 'results',
                  query: scope.skuCode ?? '',
                  resultScope: {
                    ...(scope.skuCode ? { skuCode: scope.skuCode } : {}),
                    ...(branchId ? { branchId } : {}),
                  },
                },
              };
            });
          }}
        />
      )}
    </>
  );
}
