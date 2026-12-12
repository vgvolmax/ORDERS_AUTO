import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { moneySum } from '../../domain/money';
import { Dialog, ModalNotice, useModalLayer } from '../../components/Dialog';
import type { Order, OrderLine, ValidationIssue } from '../../domain/types';
import type { WorkflowOrder } from '../../app/selectors';
import { useCloseQuantityEditor } from '../../components/useCloseQuantityEditor';
import { QuantityInput } from '../../components/QuantityInput';
import { Alert, Button } from '../../components/ui';
import { QuantitySummary } from '../../components/QuantitySummary';
import { VirtualTable, type VirtualColumn } from '../../components/VirtualTable';
import { fmtQty, money, priceSourceLabel } from '../demand/DemandPage';
import { OrderReviewButton } from './OrderReviewButton';
import './OrderDrawer.css';
import { OrderBlockerDetails } from './OrderBlockerDetails';

const orderLineKey = (line: OrderLine) => line.skuCode;

export function OrderDrawer({
  order,
  exported,
  onClose,
  onEdit,
  onSetExcluded,
  onReviewedChange,
  onExport,
  renderMovement,
  onReconcile,
  saving = false,
  reconcileDisabled = saving,
  quantityRestriction,
  actionNotice,
  exportError = '',
  onRepeatExport,
  lastExport,
  onReviewAndNext,
  dataIssues,
  threshold,
  reviewQueue = false,
}: {
  order: WorkflowOrder;
  threshold?: { scope: string; limit: number; amount: number } | undefined;
  reviewQueue?: boolean;
  exported: boolean;
  saving?: boolean | undefined;
  quantityRestriction?: string | undefined;
  actionNotice?: string | undefined;
  exportError?: string;
  onRepeatExport?: (order: Order) => void;
  lastExport?: Order | undefined;
  onReviewAndNext?: (() => Promise<void>) | undefined;
  dataIssues?: ValidationIssue[] | undefined;
  renderMovement?: ((line: OrderLine) => ReactNode) | undefined;
  onClose: () => void;
  onReconcile?: (() => void) | undefined;
  reconcileDisabled?: boolean;
  onEdit: (
    skuCode: string,
    branch: string,
    qty: number,
  ) => void | Promise<void>;
  onSetExcluded: (skuCode: string, excluded: boolean) => void | Promise<void>;
  onReviewedChange: (reviewed: boolean) => void | Promise<boolean>;
  onExport: (allowBelowThreshold: boolean) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const closeEditor = useCloseQuantityEditor(() => order.lines.map(({ branch, skuCode }) => ({ kind: 'order', orderId: order.id, branch, skuCode })), onClose);
  useModalLayer(ref, closeEditor.close);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const canNormalExport =
    order.status === 'READY' || order.status === 'EXPORTED';
  const canOverrideThreshold =
    order.status === 'BLOCKED' &&
    order.blockers.length === 1 &&
    order.blockers[0] === 'Ниже минимальной суммы';
  const reviewNextIsPrimary = reviewQueue && Boolean(onReviewAndNext);
  const reconcileIsPrimary = order.reviewed && Boolean(onReconcile) && !reviewNextIsPrimary;
  const thresholdDetails = threshold && <>
    {threshold.scope}: {money(threshold.amount)} · Минимум: {money(threshold.limit)} · Не хватает:{' '}
    {threshold.limit - threshold.amount < 0.005 ? `меньше ${money(0.01)}` : money(moneySum([threshold.limit, -threshold.amount]))}.
  </>;
  const columns: VirtualColumn<OrderLine>[] = [
    {
      key: 'sku',
      header: 'Код',
      width: '96px',
      className: 'order-drawer-code',
      render: (line) => <strong>{line.skuCode}</strong>,
    },
    { key: 'article', header: 'Артикул', width: '92px', render: (line) => line.article ?? '—' },
    { key: 'name', header: 'Наименование', width: 'minmax(135px, 1.5fr)', render: (line) => line.name },
    {
      key: 'stock', header: 'Остаток по отчёту', width: 'minmax(82px, .7fr)', className: 'num',
      render: (line) => fmtQty(line.stock),
    },
    { key: 'min', header: 'MIN', width: '44px', className: 'num', render: (line) => line.min ?? '—' },
    { key: 'max', header: 'MAX', width: '44px', className: 'num', render: (line) => line.max ?? '—' },
    {
      key: 'calculated', header: 'Расчёт до MAX', width: 'minmax(76px, .7fr)', className: 'num',
      render: (line) => <>{fmtQty(line.calculatedQty)}{renderMovement?.(line)}</>,
    },
    {
      key: 'quantity', header: 'К заказу', width: 'minmax(110px, 1fr)', className: 'order-drawer-quantity',
      render: (line) => (
        <>
          <QuantityInput
            className={line.orderQty !== line.calculatedQty ? 'manual-qty' : ''}
            aria-label={`Количество ${line.skuCode}`}
            quantityAddress={{ kind: 'order', orderId: order.id, skuCode: line.skuCode, branch: line.branch }}
            value={line.orderQty}
            disabled={line.excluded || Boolean(quantityRestriction)}
            onCommit={(qty) => onEdit(line.skuCode, line.branch, qty)}
          />
          <Button
            type="button"
            className="secondary order-line-action"
            disabled={saving}
            aria-label={
              line.excluded
                ? `Восстановить ${line.skuCode} в заказе`
                : `Исключить ${line.skuCode} из заказа`
            }
            onClick={() => onSetExcluded(line.skuCode, !line.excluded)}
          >
            {line.excluded ? 'Восстановить' : 'Исключить'}
          </Button>
          {line.warnings.map((warning) => (
            <small className="warning-text" key={warning}>{warning}</small>
          ))}
        </>
      ),
    },
    {
      key: 'price', header: 'Цена', width: 'minmax(86px, .7fr)', className: 'num',
      render: (line) => line.unitPrice == null ? 'Нет цены' : money(line.unitPrice),
    },
    {
      key: 'price-source', header: 'Источник цены', width: 'minmax(90px, .7fr)',
      render: (line) => priceSourceLabel(line.priceSource),
    },
    {
      key: 'amount', header: 'Сумма', width: 'minmax(92px, .8fr)', className: 'num',
      render: (line) => line.amount == null ? '—' : money(line.amount),
    },
  ];

  return createPortal(
    <div
      className="drawer-back"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) closeEditor.close();
      }}
    >
      <aside
        ref={ref}
        tabIndex={-1}
        className="drawer table-sheet order-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Состав заказа"
      >
        <div className="drawer-head">
          <div>
            <p className="eyebrow">Состав заказа</p>
            <h2>
              {order.supplier} → {order.branch}
            </h2>
            <p>
              {order.lines.filter((line) => line.orderQty > 0).length} SKU ·{' '}
              <QuantitySummary
                rows={order.lines.map((line) => ({
                  skuCode: line.skuCode,
                  qty: line.orderQty,
                  unit: line.unit,
                }))}
              />{' '}
              ·{' '}
              {order.totalAmount == null
                ? 'Сумма неизвестна'
                : money(order.totalAmount)}
            </p>
            <div className="order-service-flags">
              {exported && <span className="badge OK">Выгружен</span>}
              {order.manualEditCount > 0 && (
                <span className="manual-indicator">✋ {order.manualEditCount} изменено</span>
              )}
            </div>
          </div>
          <button className="close" onClick={closeEditor.close} aria-label="Закрыть">
            ×
          </button>
        </div>

        {order.blockers.length > 0 && (
          <Alert tone={canOverrideThreshold ? 'warning' : 'danger'}>
            <strong>
              {canOverrideThreshold
                ? 'Заказ ниже минимального порога.'
                : 'Заказ заблокирован.'}
            </strong>{' '}
            {canOverrideThreshold && thresholdDetails
              ? <p>{thresholdDetails}</p>
              : <OrderBlockerDetails order={order} dataIssues={dataIssues} />}
          </Alert>
        )}
        {lastExport && !exported && <p className="muted">
          Последняя выгрузка: {lastExport.totalAmount === null ? 'сумма неизвестна' : money(lastExport.totalAmount)}
          {lastExport.exportedAt && ` · ${new Date(lastExport.exportedAt).toLocaleString('ru-RU')}`}
          {lastExport.exportedAt && onRepeatExport && <Button className="link" disabled={saving}
            onClick={() => onRepeatExport(lastExport)}>Скачать CSV последней выгрузки</Button>}
        </p>}
        <ModalNotice />
        {quantityRestriction && <Alert>{quantityRestriction}</Alert>}
        {!quantityRestriction && actionNotice && <small className="muted" role="status">{actionNotice}</small>}
        {exportError && <Alert tone="danger">{exportError}</Alert>}

        <VirtualTable
          rows={order.lines}
          columns={columns}
          getRowKey={orderLineKey}
          maxHeight="calc(100vh - 260px)"
          estimateRowHeight={78}
        />

        <div className="drawer-actions order-drawer-actions">
          <OrderReviewButton
            label="Заказ проверен"
            reviewed={order.reviewed}
            disabled={saving}
            onChange={onReviewedChange}
          />
          {!order.reviewed && (
            <Button className={reviewNextIsPrimary ? 'secondary' : ''} disabled={saving} onClick={async () => {
              if (await onReviewedChange(true) === true) closeEditor.close();
            }}>Проверить и закрыть</Button>
          )}
          {onReviewAndNext && (
            <Button className={reviewNextIsPrimary ? '' : 'secondary'} disabled={saving}
              onClick={() => void onReviewAndNext()}>
              {order.reviewed ? 'Следующий к проверке' : 'Проверить и следующий'}
            </Button>
          )}
          {order.reviewed && (
            <Button className={reconcileIsPrimary || reviewNextIsPrimary ? 'secondary' : ''} onClick={closeEditor.close}>
              Закрыть состав
            </Button>
          )}
          {onReconcile && (
            <span className="order-reconcile-control">
              <Button className={reconcileIsPrimary ? '' : 'secondary'} disabled={reconcileDisabled}
                aria-describedby="order-reconcile-basis" onClick={onReconcile}>Сверить счёт</Button>
              <small className="muted" id="order-reconcile-basis">
                {lastExport ? 'По последней выгрузке' : exported ? 'По составу сеанса' : 'По текущему составу'}
              </small>
            </span>
          )}
          {canOverrideThreshold && (
            <Button
              className="secondary danger-action"
              disabled={saving}
              onClick={() => setOverrideOpen(true)}
            >
              Выгрузить несмотря на порог
            </Button>
          )}
          {!canOverrideThreshold && (
            <Button className="secondary" disabled={!canNormalExport || saving} onClick={() => exported && lastExport?.exportedAt && onRepeatExport ? onRepeatExport(lastExport) : onExport(false)}>
              {order.status === 'EXPORTED' ? 'Скачать CSV ещё раз' : 'Скачать CSV заказа'}
            </Button>
          )}
        </div>
      </aside>
      {closeEditor.confirmation}
      {overrideOpen && (
        <Dialog
          title="Выгрузить заказ ниже порога?"
          onClose={() => setOverrideOpen(false)}
          actions={
            <>
              <Button
                className="secondary"
                onClick={() => setOverrideOpen(false)}
              >
                Отмена
              </Button>
              <Button
                onClick={() => {
                  setOverrideOpen(false);
                  onExport(true);
                }}
              >
                Выгрузить несмотря на порог
              </Button>
            </>
          }
        >
          {thresholdDetails && <p>{thresholdDetails}</p>}
          <p>
            Заказ ниже установленной минимальной суммы. Он будет выгружен с
            текущими количествами.
          </p>
        </Dialog>
      )}
    </div>,
    document.body,
  );
}
