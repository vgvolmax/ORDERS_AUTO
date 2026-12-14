import { useContext, useId, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { StoreContext } from '../../app/appStore';
import { useAppBoxDraft } from '../../app/useAppBoxDraft';
import { useBeforeUnloadWarning } from '../../app/useBeforeUnloadWarning';
import { Dialog, ModalNotice, useModalLayer } from '../../components/Dialog';
import { VirtualTable } from '../../components/VirtualTable';
import { productColumns } from '../../components/productColumns';
import { Alert, Button, SearchInput } from '../../components/ui';
import { fmtQty, money } from '../demand/DemandPage';
import type {
  TransferDirection,
  TransferDocument,
  TransferDocumentLine,
  TransferStockView,
} from './transferDocuments';
import { summarizeTransferDocuments, transferDecisionLabel } from './transferDocuments';
import { TransferDirectionsPopover } from './TransferDirectionsPopover';
import { TransferQuantityEditor, transferQuantityWarnings, type ReadTransferQuantity } from './TransferQuantityEditor';
import './TransferDrawer.css';

const noQuantitySubscription = () => () => {};
const normalizeQuery = (text: string) => text.trim().toLocaleLowerCase('ru');
const matchesQuery = (line: TransferDocumentLine, query: string) =>
  [line.skuCode, line.article ?? '', line.name]
    .join(' ')
    .toLocaleLowerCase('ru')
    .includes(query);

export function TransferDrawer({
  document: doc,
  selected,
  onSelection,
  onReject,
  onRevoke,
  onRevokeMany,
  onAccept,
  onExport,
  onExportWorkbook,
  onEditQuantity,
  quantityDetails,
  directionsBySku,
  exportCount,
  onClose,
  stale,
  replaced = false,
  readOnly = false,
  busy,
  saving,
  error,
  ariaLabel = 'Состав перемещения',
}: {
  document: TransferDocument;
  selected: string[];
  onSelection: (ids: string[]) => void;
  onReject: (id: string) => void;
  onRevoke?: ((id: string) => void) | undefined;
  onRevokeMany?: ((ids: string[]) => void) | undefined;
  onAccept: (ids: string[]) => void;
  onExport?: (() => void) | undefined;
  onExportWorkbook?: (() => void) | undefined;
  onEditQuantity?: ((sourceLineId: string, qty: number) => Promise<void>) | undefined;
  quantityDetails?: ReadTransferQuantity | undefined;
  directionsBySku?: ReadonlyMap<string, TransferDirection[]> | undefined;
  exportCount: number;
  onClose: () => void;
  stale: boolean;
  replaced?: boolean;
  readOnly?: boolean;
  busy: boolean;
  saving: boolean;
  error: string;
  ariaLabel?: string;
}) {
  const store = useContext(StoreContext);
  const editor = store?.shared?.quantityEditor;
  const runId = useRef(store?.state.rebalance.proposal?.runId).current;
  const ref = useRef<HTMLElement>(null);
  const directionsId = useId();
  const [query, setQuery] = useState('');
  const [acceptedSelection, setAcceptedSelection] = useState<string[]>([]);
  const [product, setProduct] = useState<TransferDocumentLine | null>(null);
  const [directionContext, setDirectionContext] = useState<{
    lineId: string;
    anchor: HTMLButtonElement;
  } | null>(null);
  const quantityDrafts = useRef(new Map<string, string>());
  const [, updateQuantityDrafts] = useState(0);
  const [discardOpen, setDiscardOpen] = useState(false);
  const search = normalizeQuery(query);
  const rows = doc.lines.filter((line) => matchesQuery(line, search));
  const directionLine = rows.find((line) => line.id === directionContext?.lineId);
  const activeDirections = directionLine && directionsBySku?.get(directionLine.skuCode);
  const directionQuantity = directionLine && directionLine.decision !== 'ACCEPTED'
    ? quantityDetails?.(directionLine.sourceLineId) ?? null
    : null;
  const directionWarnings =
    directionQuantity && directionLine?.originalQty !== undefined &&
    directionLine.originalQty !== directionLine.qty
      ? transferQuantityWarnings(directionQuantity)
      : [];
  function closeDirections(restoreFocus: boolean) {
    setDirectionContext(null);
    if (restoreFocus && directionContext?.anchor.isConnected)
      directionContext.anchor.focus({ preventScroll: true });
  }
  function changeQuery(value: string) {
    const nextSearch = normalizeQuery(value);
    if (editor && runId && nextSearch && nextSearch !== search) {
      for (const line of rows) {
        if (line.decision === 'PROPOSED' && !matchesQuery(line, nextSearch)) {
          editor.detach({ kind: 'transfer', runId, sourceLineId: line.sourceLineId });
        }
      }
    }
    setQuery(value);
    closeDirections(false);
  }
  function setQuantityDraft(lineId: string, value: string | undefined) {
    const drafts = quantityDrafts.current;
    const wasDirty = drafts.has(lineId);
    if (value === undefined) drafts.delete(lineId);
    else drafts.set(lineId, value);
    // AppBox's cell owns its text. The drawer only needs the dirty transition.
    if (!editor || wasDirty !== (value !== undefined)) updateQuantityDrafts(n => n + 1);
  }
  const isUnsavedQuantity = (line: TransferDocumentLine) =>
    line.decision === 'PROPOSED' && quantityDrafts.current.has(line.id);
  const unsavedQuantityCount = doc.lines.filter(isUnsavedQuantity).length;
  const hasUnsavedQuantities = unsavedQuantityCount > 0;
  const hiddenQuantityCount = unsavedQuantityCount - rows.filter(isUnsavedQuantity).length;
  const checkNeeded = store?.shared?.checkNeeded;
  const savingQuantity = useSyncExternalStore(editor?.subscribe ?? noQuantitySubscription, () => Boolean(
    editor && runId && doc.lines.some(({ sourceLineId }) =>
      editor.get({ kind: 'transfer', runId, sourceLineId })?.phase === 'saving',
    ),
  ));
  useBeforeUnloadWarning(hasUnsavedQuantities);
  function discardQuantities() {
    if (editor && runId) for (const line of doc.lines) {
      editor.close({ kind: 'transfer', runId, sourceLineId: line.sourceLineId });
    }
    quantityDrafts.current.clear();
    updateQuantityDrafts(n => n + 1);
    setDiscardOpen(false);
  }
  useAppBoxDraft(hasUnsavedQuantities, discardQuantities);
  function closeDrawer() {
    const onlyPending = checkNeeded && editor && runId && doc.lines.every(line => !isUnsavedQuantity(line) ||
      editor.get({ kind: 'transfer', runId, sourceLineId: line.sourceLineId })?.phase === 'saving');
    if (hasUnsavedQuantities && !onlyPending) setDiscardOpen(true);
    else {
      discardQuantities();
      onClose();
    }
  }
  useModalLayer(ref, () => {
    if (directionLine) closeDirections(true);
    else closeDrawer();
  });
  const eligible = rows.filter((l) => l.decision === 'PROPOSED');
  const acceptedRows = rows.filter(
    (l) => l.decision === 'ACCEPTED' && l.transferId,
  );
  const acceptedSelected = new Set(acceptedSelection);
  const revokeIds = acceptedRows
    .filter((l) => acceptedSelected.has(l.transferId!))
    .map((l) => l.transferId!);
  const hiddenRevokeCount = doc.lines.filter(
    (l) =>
      l.decision === 'ACCEPTED' &&
      l.transferId &&
      acceptedSelected.has(l.transferId) &&
      !acceptedRows.includes(l),
  ).length;
  const hasProposals = doc.lines.some((l) => l.decision !== 'ACCEPTED');
  const selectedIds = new Set(selected);
  const routeSelected = eligible.filter(line => selectedIds.has(line.sourceLineId)).map(line => line.sourceLineId);
  const summary = summarizeTransferDocuments([doc], selectedIds);
  const hiddenSelectedCount = summary.selectedCount - routeSelected.length;
  const acceptLabel = query.trim()
    ? `Принять выбранные по фильтру (${routeSelected.length})`
    : `Принять выбранные в перемещении (${routeSelected.length})`;
  const disabled = stale || replaced || busy || readOnly;
  const selectedAmount = summarizeTransferDocuments([
    { ...doc, lines: eligible.filter(line => selectedIds.has(line.sourceLineId)) },
  ]).totalAmount;
  const revokeAmount = summarizeTransferDocuments([
    {
      ...doc,
      lines: acceptedRows.filter((l) => acceptedSelected.has(l.transferId!)),
    },
  ]).totalAmount;
  const amount = (value: number | null) =>
    value === null ? 'Сумма неизвестна' : money(value);
  return createPortal(
    <div
      className="drawer-back"
      role="presentation"
      onMouseDown={(e) => {
        if (e.currentTarget === e.target) closeDrawer();
      }}
    >
      <aside
        ref={ref}
        tabIndex={-1}
        className="drawer table-sheet transfer-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
      >
        <div className="drawer-head">
          <div className="transfer-heading">
            <p className="eyebrow">Состав перемещения</p>
            <h2>
              {doc.fromName} → {doc.toName}
            </h2>
            <p>
              {doc.skuCount} SKU · Принято строк: {summary.acceptedCount} из{' '}
              {summary.activeCount}
            </p>
          </div>
          <div className="transfer-financial-summary">
            <div aria-label="Сумма перемещения">
              <small>Всего в перемещении</small>
              <strong>{amount(summary.totalAmount)}</strong>
            </div>
            <div aria-label="Принято на сумму в перемещении">
              <small>Принято в перемещении</small>
              <strong>{amount(summary.acceptedAmount)}</strong>
            </div>
            <div aria-label="Выбрано на сумму в перемещении">
              <small>
                {hasProposals ? 'К принятию' : 'К отмене'} по поиску ·{' '}
                {hasProposals ? routeSelected.length : revokeIds.length} поз.
              </small>
              <strong>
                {amount(hasProposals ? selectedAmount : revokeAmount)}
              </strong>
            </div>
          </div>
          <button className="close" aria-label="Закрыть" onClick={closeDrawer}>
            ×
          </button>
        </div>
        {replaced ? <Alert tone="warning">
          Перемещения уже рассчитаны заново. Здесь показан предыдущий расчёт.
          {hasUnsavedQuantities && ' Скопируйте введённые количества, если нужно перенести их в новый расчёт.'}
        </Alert> : stale && (
          <Alert tone="warning">
            Предложения устарели. Закройте карточку и рассчитайте перемещения
            заново. Принятые строки сохраняются.
          </Alert>
        )}
        <ModalNotice />
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="filters compact-filters transfer-toolbar">
          <label>
            Поиск
            <SearchInput
              aria-label="Поиск по составу перемещения"
              placeholder="Код, артикул или наименование"
              value={query}
              onValueChange={changeQuery}
            />
          </label>
          {hasProposals && (
            <label className="checkbox-control">
              <input
                type="checkbox"
                aria-label="Выбрать все предложения по поиску"
                checked={
                  eligible.length > 0 && routeSelected.length === eligible.length
                }
                disabled={disabled || !eligible.length}
                onChange={(e) => {
                  const ids = new Set(eligible.map((l) => l.sourceLineId));
                  onSelection(
                    e.target.checked
                      ? [...new Set([...selected, ...ids])]
                      : selected.filter((id) => !ids.has(id)),
                  );
                }}
              />
              Предложения по поиску ({eligible.length})
            </label>
          )}
          {onRevokeMany && (
            <label className="checkbox-control">
              <input
                type="checkbox"
                aria-label="Выбрать все принятые по поиску"
                checked={
                  acceptedRows.length > 0 &&
                  acceptedRows.every((l) => acceptedSelected.has(l.transferId!))
                }
                disabled={busy || !acceptedRows.length}
                onChange={(e) => {
                  const ids = new Set(acceptedRows.map((l) => l.transferId!));
                  setAcceptedSelection(
                    e.target.checked
                      ? [...new Set([...acceptedSelection, ...ids])]
                      : acceptedSelection.filter((id) => !ids.has(id)),
                  );
                }}
              />
              Принятые по поиску ({acceptedRows.length})
            </label>
          )}
          <span aria-live="polite">Позиций по поиску: {rows.length}</span>
        </div>
        <p className="transfer-stock-help">
          Предложено: сейчас → после строки. Принято: по отчёту → с принятыми.
          Цена MIN/MAX — справочная.
        </p>
        <div className="transfer-table-frame">
          <VirtualTable
            rows={rows}
            estimateRowHeight={88}
            maxHeight="100%"
            getRowKey={(l) => l.id}
            emptyMessage={
              doc.lines.length
                ? 'Нет позиций по выбранному поиску.'
                : 'В этом направлении больше нет позиций.'
            }
            columns={[
              {
                key: 'check',
                header: '',
                width: '36px',
                render: (l) =>
                  l.decision === 'ACCEPTED' ? (
                    onRevokeMany ? (
                      <input
                        type="checkbox"
                        aria-label={`Выбрать принятое перемещение ${l.skuCode} ${doc.fromName} → ${doc.toName}`}
                        checked={acceptedSelected.has(l.transferId!)}
                        disabled={busy}
                        onChange={(e) =>
                          setAcceptedSelection(
                            e.target.checked
                              ? [
                                  ...new Set([
                                    ...acceptedSelection,
                                    l.transferId!,
                                  ]),
                                ]
                              : acceptedSelection.filter(
                                  (id) => id !== l.transferId,
                                ),
                          )
                        }
                      />
                    ) : (
                      '—'
                    )
                  ) : (
                    <input
                      type="checkbox"
                      aria-label={[
                        'Выбрать перемещение',
                        l.skuCode,
                        doc.fromName,
                        '→',
                        doc.toName,
                      ].join(' ')}
                      checked={selectedIds.has(l.sourceLineId)}
                      disabled={disabled || l.decision === 'REJECTED'}
                      onChange={(e) =>
                        onSelection(
                          e.target.checked
                            ? [...new Set([...selected, l.sourceLineId])]
                            : selected.filter((id) => id !== l.sourceLineId),
                        )
                      }
                    />
                  ),
              },
              ...productColumns<TransferDocumentLine>(
                (l) => ({ code: l.skuCode, article: l.article, name: l.name }),
                {
                  code: { width: '94px' },
                  article: { width: '90px' },
                  name: {
                    width: 'minmax(144px, 1.5fr)',
                    render: (l) => {
                      const directionCount = directionsBySku?.get(l.skuCode)?.length ?? 0;
                      const expanded = directionLine?.id === l.id;
                      return (
                        <>
                          <button
                            type="button"
                            className="transfer-product-name"
                            aria-label={`Показать полное название ${l.skuCode}`}
                            onClick={() => {
                              closeDirections(false);
                              setProduct(l);
                            }}
                          >
                            {l.name}
                          </button>
                          {directionCount > 0 && (
                            <button
                              type="button"
                              className="link transfer-directions-trigger"
                              aria-label={`Направления ${directionCount} для ${l.skuCode}`}
                              aria-haspopup="dialog"
                              aria-expanded={expanded}
                              aria-controls={expanded ? directionsId : undefined}
                              onClick={(event) =>
                                expanded
                                  ? closeDirections(true)
                                  : setDirectionContext({ lineId: l.id, anchor: event.currentTarget })
                              }
                            >
                              Направления {directionCount}
                            </button>
                          )}
                        </>
                      );
                    },
                  },
                },
              ),
              {
                key: 'from',
                header: 'Отправитель · остаток',
                width: 'minmax(112px, 1fr)',
                render: (l) => <Stock values={l.from} line={l} />,
              },
              {
                key: 'to',
                header: 'Получатель · остаток',
                width: 'minmax(112px, 1fr)',
                render: (l) => <Stock values={l.to} line={l} />,
              },
              {
                key: 'qty',
                header: 'Количество',
                width: 'minmax(136px, .85fr)',
                render: (l) =>
                  l.decision === 'PROPOSED' && onEditQuantity ? (
                    <TransferQuantityEditor
                      line={l}
                      draft={quantityDrafts.current.get(l.id)}
                      disabled={disabled}
                      readOnly={replaced}
                      quantityDetails={quantityDetails}
                      onDraft={(value) => setQuantityDraft(l.id, value)}
                      onSave={onEditQuantity}
                    />
                  ) : (
                    <div className="transfer-quantity">
                      <strong>{fmtQty(l.qty)}</strong>
                      <small>Ед. изм.: {l.unit ?? 'ед.'}</small>
                      {l.originalQty !== undefined && l.originalQty !== l.qty && (
                        <small className="transfer-manual-qty">Вручную · расчёт {fmtQty(l.originalQty)}</small>
                      )}
                    </div>
                  ),
              },
              {
                key: 'decision',
                header: 'Решение',
                width: 'minmax(98px, .8fr)',
                render: (l) => (
                  <div className="transfer-line-actions">
                    <span data-decision={l.decision}>
                      {transferDecisionLabel[l.decision]}
                    </span>
                    {l.transferId ? (
                      onRevoke && (
                        <button
                          className="link"
                          disabled={busy}
                          aria-label={[
                            'Отменить принятие',
                            l.skuCode,
                            doc.fromName,
                            '→',
                            doc.toName,
                          ].join(' ')}
                          onClick={() => onRevoke(l.transferId!)}
                        >
                          Отменить принятие
                        </button>
                      )
                    ) : (
                      <button
                        className="link"
                        disabled={busy || readOnly}
                        onClick={() => {
                          setQuantityDraft(l.id, undefined);
                          onReject(l.sourceLineId);
                        }}
                      >
                        {l.decision === 'REJECTED' ? 'Вернуть' : 'Отклонить'}
                      </button>
                    )}
                  </div>
                ),
              },
              {
                key: 'cost',
                header: 'Цена · сумма',
                width: 'minmax(106px, 1fr)',
                className: 'transfer-cost num',
                render: (l) => (
                  <>
                    <small>
                      Цена:{' '}
                      {l.unitPrice === null ? 'Нет цены' : money(l.unitPrice)}
                    </small>
                    <span>
                      {l.amount === null ? 'Сумма неизвестна' : money(l.amount)}
                    </span>
                  </>
                ),
              },
            ]}
          />
        </div>
        <p className="transfer-scope-note">
          {hasProposals && !replaced &&
            'Принятие — все отмеченные позиции текущего поиска, включая строки за пределами экрана. '}
          {onExportWorkbook && onExport
            ? 'Excel и CSV содержат принятые позиции всего перемещения.'
            : onExportWorkbook
              ? 'Excel содержит принятые позиции всего перемещения.'
              : onExport && 'CSV — принятые позиции всего перемещения.'}
          {onRevokeMany && (
            <>
              {' '}
              Отмена — отмеченные принятые строки текущего поиска.
              {hiddenRevokeCount > 0 &&
                ` Скрыто поиском: ${hiddenRevokeCount}; в отмену не попадут.`}
            </>
          )}
        </p>
        <div className="drawer-actions transfer-drawer-actions">
          <div className="transfer-selection-summary">
            {hasProposals && (
              <>
                <strong>Выбрано к принятию: {routeSelected.length}</strong>
                <span>{amount(selectedAmount)}</span>
                {hiddenSelectedCount > 0 && <small role="status">Скрыто фильтром: {hiddenSelectedCount} · не будут приняты</small>}
              </>
            )}
            {onRevokeMany && (
              <small>
                К отмене: {revokeIds.length} · {amount(revokeAmount)}
              </small>
            )}
            {!checkNeeded && (savingQuantity || (saving && !store?.shared?.actionBlocked)) &&
              <small role="status">Сохраняем изменения…</small>}
            {!checkNeeded && !savingQuantity && hasUnsavedQuantities && (
              <small role="status">
                {hiddenQuantityCount > 0
                  ? `Поиском скрыты правки количества: ${hiddenQuantityCount}. Сбросьте поиск, чтобы вернуться к ним.`
                  : replaced ? 'Есть несохранённые количества.' : 'Сохраните или отмените правки количества.'}
              </small>
            )}
          </div>
          <div className="transfer-action-buttons">
            {onExportWorkbook && (
              <Button
                aria-label={`Скачать Excel принятых позиций (${exportCount})`}
                disabled={busy || !exportCount}
                onClick={onExportWorkbook}
              >
                Excel принятых ({exportCount})
              </Button>
            )}
            {onExport && (
              <Button
                className="secondary"
                aria-label={`Скачать CSV принятых позиций (${exportCount})`}
                disabled={busy || !exportCount}
                onClick={onExport}
              >
                CSV принятых ({exportCount})
              </Button>
            )}
            <Button
              className="secondary"
              aria-label="Закрыть карточку"
              onClick={closeDrawer}
            >
              Закрыть
            </Button>
            {onRevokeMany && (
              <Button
                className="secondary"
                disabled={busy || !revokeIds.length}
                aria-label={`Отменить выбранные принятые (${revokeIds.length})`}
                onClick={() => onRevokeMany(revokeIds)}
              >
                Отменить принятые ({revokeIds.length})
              </Button>
            )}
            {hasProposals && (
              <Button
                disabled={disabled || hasUnsavedQuantities || !routeSelected.length}
                onClick={() => onAccept(routeSelected)}
              >
                {busy ? 'Подготовка…' : acceptLabel}
              </Button>
            )}
          </div>
        </div>
        {directionContext && directionLine && activeDirections && (
          <TransferDirectionsPopover
            id={directionsId}
            anchor={directionContext.anchor}
            skuCode={directionLine.skuCode}
            unit={directionLine.unit}
            directions={activeDirections}
            currentDirectionId={doc.id}
            quantity={directionQuantity}
            warnings={directionWarnings}
            onClose={closeDirections}
          />
        )}
        {discardOpen && (
          <Dialog
            title="Закрыть карточку без сохранения?"
            onClose={() => setDiscardOpen(false)}
            actions={
              <>
                <Button className="secondary" onClick={() => setDiscardOpen(false)}>
                  {replaced ? 'Вернуться к карточке' : 'Продолжить редактирование'}
                </Button>
                <Button
                  disabled={busy || (savingQuantity && !checkNeeded)}
                  onClick={() => {
                    flushSync(discardQuantities);
                    onClose();
                  }}
                >
                  {checkNeeded ? 'Закрыть и сбросить неотправленный ввод' : 'Закрыть без сохранения'}
                </Button>
              </>
            }
          >
            <p>{checkNeeded ? 'Проверка отправленных изменений останется доступна после закрытия. Неотправленный ввод будет сброшен.'
              : savingQuantity ? 'Дождитесь сохранения количества.' : 'Несохранённые правки количества будут сброшены.'}</p>
          </Dialog>
        )}
        {product && (
          <Dialog
            title={`Товар ${product.skuCode}`}
            onClose={() => setProduct(null)}
          >
            <dl className="transfer-product-details">
              <dt>Код1С</dt>
              <dd>{product.skuCode}</dd>
              <dt>Артикул</dt>
              <dd>{product.article ?? 'Не указан'}</dd>
              <dt>Наименование</dt>
              <dd>{product.name}</dd>
            </dl>
          </Dialog>
        )}
      </aside>
    </div>,
    document.body,
  );
}
function Stock({
  values,
  line,
}: {
  values: TransferStockView | null;
  line: TransferDocumentLine;
}) {
  if (!values) return <span>Нет данных снимка</span>;
  return (
    <div className="transfer-stock">
      <strong>
        {fmtQty(
          line.decision === 'ACCEPTED' ? values.physical : values.current,
        )}{' '}
        → {fmtQty(values.afterLine)}
      </strong>
      <small>
        MIN {values.min === null ? '—' : fmtQty(values.min)} · MAX{' '}
        {values.max === null ? '—' : fmtQty(values.max)}
      </small>
      {line.decision !== 'ACCEPTED' && (
        <small>По отчёту: {fmtQty(values.physical)}</small>
      )}
    </div>
  );
}
