import { useContext, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StoreContext } from '../../app/appStore';
import { AppBoxQuantityInput } from '../../components/AppBoxQuantityInput';
import { BrandIcon } from '../../components/BrandIcon';
import { Button } from '../../components/ui';
import type { TransferQuantityDetails } from '../../domain/rebalancing/manualTransferQuantity';
import { fmtQty, money } from '../demand/DemandPage';
import type { TransferDocumentLine } from './transferDocuments';

export type ReadTransferQuantity = (
  sourceLineId: string,
  qty?: number,
) => TransferQuantityDetails | null;

const noSubscription = () => () => undefined;

export function TransferQuantityEditor({
  line,
  draft: localDraft,
  disabled,
  readOnly = false,
  quantityDetails,
  onDraft,
  onSave,
}: {
  line: TransferDocumentLine;
  draft: string | undefined;
  disabled: boolean;
  readOnly?: boolean;
  quantityDetails: ReadTransferQuantity | undefined;
  onDraft: (value: string | undefined) => void;
  onSave: (sourceLineId: string, qty: number) => Promise<void>;
}) {
  const store = useContext(StoreContext);
  const feedbackId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const restoreFocus = useRef(false);
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const { originalQty } = line;
  const manual = originalQty !== undefined && originalQty !== line.qty;
  useLayoutEffect(() => {
    if (saving || disabled || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [disabled, saving]);
  const editor = readOnly ? undefined : store?.shared?.quantityEditor;
  const runId = store?.state.rebalance.proposal?.runId;
  const address = runId && { kind: 'transfer' as const, runId, sourceLineId: line.sourceLineId };
  const cellDraft = useSyncExternalStore(editor?.subscribe ?? noSubscription,
    () => address ? editor?.get(address) : undefined);
  const draft = editor
    ? cellDraft && cellDraft.text !== String(cellDraft.value) ? cellDraft.text : undefined
    : localDraft;
  const qty = Number(draft);
  const validQty = Number.isSafeInteger(qty) && qty > 0;
  const details =
    draft !== undefined && validQty
      ? quantityDetails?.(line.sourceLineId, qty)
      : draft === undefined && reviewing && manual
        ? quantityDetails?.(line.sourceLineId)
        : undefined;
  const unit = line.unit ?? 'ед.';
  let validation = '';
  if (draft !== undefined) {
    if (!validQty) validation = 'Введите целое количество больше нуля.';
    else if (details === null) validation = 'Количество недоступно для правки.';
    else if (details && qty > details.maxQty) {
      validation = `Максимум для этого направления: ${fmtQty(details.maxQty)} ${unit}.`;
    }
  }
  const error = validation || saveError;
  const warnings = details && !validation ? transferQuantityWarnings(details) : [];

  // Embedded hosts can block native form submission.
  async function saveQuantity() {
    if (draft === undefined || validation || disabled || readOnly || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError('');
    try {
      await onSave(line.sourceLineId, qty);
      onDraft(undefined);
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'Количество не сохранено.');
    } finally {
      savingRef.current = false;
      restoreFocus.current = true;
      setSaving(false);
    }
  }

  if (editor && address) {
    return <div className="transfer-quantity">
      <AppBoxQuantityInput address={address} editor={editor} busy={store?.shared?.quantityBusy?.(address) ?? false}
        disabled={disabled} value={line.qty} min={1} step={1} aria-label={`Количество ${line.skuCode}`}
        aria-describedby={warnings.length ? feedbackId : undefined} onDraftChange={onDraft}
        validate={text => Number(text) < 1 ? 'Введите целое количество больше нуля.' : validation} />
      <small>Ед. изм.: {unit}</small>
      {manual && <small className="transfer-manual-qty">Вручную · расчёт {fmtQty(originalQty)}</small>}
      {warnings.length > 0 && <ul id={feedbackId} className="warning-text">
        {warnings.map(warning => <li key={warning}>{warning}</li>)}
      </ul>}
    </div>;
  }

  return (
    <div
      className="transfer-quantity"
      aria-busy={saving}
      onFocus={() => setReviewing(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setReviewing(false);
      }}
    >
      <div className="transfer-quantity-controls">
        <input
          ref={inputRef}
          type={readOnly ? 'text' : 'number'}
          className="input"
          min={1}
          max={details?.maxQty}
          step={1}
          aria-label={`Количество ${line.skuCode}`}
          aria-invalid={Boolean(error)}
          aria-describedby={error || warnings.length ? feedbackId : undefined}
          value={draft ?? line.qty}
          disabled={disabled && !readOnly}
          readOnly={saving || readOnly}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void saveQuantity();
          }}
          onChange={(event) => {
            setSaveError('');
            const value = event.currentTarget.value;
            onDraft(value === String(line.qty) ? undefined : value);
          }}
        />
        {draft !== undefined && (
          <>
            <Button
              type="button"
              onClick={() => void saveQuantity()}
              className="secondary"
              aria-label={`Сохранить количество ${line.skuCode}`}
              title="Сохранить количество (Enter)"
              disabled={disabled || readOnly || saving || Boolean(validation)}
            >
              <BrandIcon name="check" />
            </Button>
            <button
              className="link"
              type="button"
              aria-label={`Отменить правку количества ${line.skuCode}`}
              title="Отменить правку"
              disabled={saving}
              onClick={() => {
                onDraft(undefined);
                setSaveError('');
                inputRef.current?.focus({ preventScroll: true });
              }}
            >
              ×
            </button>
          </>
        )}
      </div>
      <small>Ед. изм.: {unit}</small>
      {manual && (
        <small className="transfer-manual-qty">Вручную · расчёт {fmtQty(originalQty)}</small>
      )}
      {(error || warnings.length > 0) && (
        <div id={feedbackId} className="transfer-quantity-feedback">
          {error && <small className="danger-text" role="alert">{error}</small>}
          {warnings.length > 0 && (
            <ul className="warning-text">
              {warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function transferQuantityWarnings(details: TransferQuantityDetails) {
  const warnings: string[] = [];
  const { donorAfter, donorMax, recipientAfter, recipientMax, recipientTarget } = details;
  if (donorMax !== null && donorAfter < donorMax)
    warnings.push(`Остаток отправителя ниже MAX: ${fmtQty(donorAfter)} из ${fmtQty(donorMax)}.`);
  if (recipientMax !== null && recipientAfter > recipientMax)
    warnings.push(`Остаток получателя выше MAX: ${fmtQty(recipientAfter)} при MAX ${fmtQty(recipientMax)}.`);
  else if (recipientTarget !== null && recipientAfter > recipientTarget)
    warnings.push(`Остаток получателя выше цели: ${fmtQty(recipientAfter)} при цели ${fmtQty(recipientTarget)}.`);
  if (details.belowAmountThreshold && details.amountThreshold !== null)
    warnings.push(
      details.amount === null
        ? `Нельзя проверить порог ${money(details.amountThreshold)}: нет цены.`
        : `Сумма ниже порога: ${money(details.amount)} при пороге ${money(details.amountThreshold)}.`,
    );
  return warnings;
}
