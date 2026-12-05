import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type InputHTMLAttributes,
} from 'react';
import { StoreContext } from '../app/appStore';
import type { QuantityAddress } from '../appbox/editableCells';
import { AppBoxQuantityInput } from './AppBoxQuantityInput';
import { WorkspaceConflictError } from '../domain/workspace';
import { useAppBoxDraft } from '../app/useAppBoxDraft';

type QuantityInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: number;
  onCommit: (qty: number) => void | Promise<void>;
  saveErrorMessage?: string;
  invalidValueMessage?: string;
};

export function QuantityInput({ quantityAddress, ...props }: QuantityInputProps & { quantityAddress?: QuantityAddress }) {
  const shared = useContext(StoreContext)?.shared;
  if (quantityAddress && shared?.quantityEditor) {
    const { onCommit: _commit, saveErrorMessage: _saveError, invalidValueMessage, value, ...input } = props;
    return <AppBoxQuantityInput {...input} value={value} address={quantityAddress} editor={shared.quantityEditor}
      busy={shared.quantityBusy?.(quantityAddress) ?? false}
      validate={(text) => text === '' || !Number.isFinite(Number(text)) || Number(text) < 0 ? invalidValueMessage : undefined} />;
  }
  return <LocalQuantityInput {...props} />;
}

function LocalQuantityInput({
  value,
  onCommit,
  className = '',
  step = 'any',
  saveErrorMessage = 'Количество не сохранено. Повторите ввод.',
  invalidValueMessage = 'Введите неотрицательное количество.',
  ...props
}: QuantityInputProps) {
  const errorId = useId();
  const [draft, setDraft] = useState(String(value)),
    [error, setError] = useState(''),
    [saving, setSaving] = useState(0);
  const committed = useRef(value),
    pending = useRef(0),
    sequence = useRef(0),
    rejectedDraft = useRef<{ previousValue: number; savedQuantity?: number | undefined } | null>(null);
  const visibleError = props.disabled ? '' : error;
  committed.current = value;
  useAppBoxDraft(Boolean(rejectedDraft.current) || draft === '' || !Number.isFinite(Number(draft)) || Number(draft) < 0, () => {
    rejectedDraft.current = null;
    setDraft(String(committed.current));
    setError('');
  });
  useEffect(() => {
    if (pending.current === 0 && !rejectedDraft.current) setDraft(String(value));
  }, [value]);
  function change(text: string) {
    rejectedDraft.current = null;
    setDraft(text);
    setError('');
    if (text === '') return;
    const qty = Number(text);
    if (!Number.isFinite(qty) || qty < 0) return;
    const current = ++sequence.current;
    pending.current++;
    setSaving(pending.current);
    const finish = (outcome: 'saved' | 'failed', reason?: unknown) => {
      pending.current--;
      setSaving(pending.current);
      if (outcome === 'failed' && current === sequence.current) {
        rejectedDraft.current = reason instanceof WorkspaceConflictError
          ? { previousValue: committed.current, savedQuantity: reason.savedQuantity }
          : null;
        if (!rejectedDraft.current) setDraft(String(committed.current));
        setError(reason instanceof WorkspaceConflictError ? reason.message : saveErrorMessage);
      }
    };
    try {
      const result = onCommit(qty);
      if (result && typeof result.then === 'function')
        void result.then(
          () => finish('saved'),
          (error) => finish('failed', error),
        );
      else finish('saved');
    } catch (error) {
      finish('failed', error);
    }
  }
  return (
    <>
      <input
        {...props}
        className={`input ${className}`}
        type="number"
        min="0"
        step={step}
        value={props.disabled ? value : draft}
        aria-busy={saving > 0}
        aria-invalid={Boolean(visibleError)}
        aria-describedby={
          [props['aria-describedby'], visibleError ? errorId : null]
            .filter(Boolean)
            .join(' ') || undefined
        }
        onChange={(e) => change(e.target.value)}
        onBlur={(e) => {
          props.onBlur?.(e);
          if (
            draft === '' ||
            !Number.isFinite(Number(draft)) ||
            Number(draft) < 0
          ) {
            setDraft(String(committed.current));
            setError(invalidValueMessage);
          }
        }}
      />
      {visibleError && (
        <>
          <small id={errorId} className="danger-text" role="alert">
            {visibleError}
          </small>
          {rejectedDraft.current && (
            <button type="button" className="link" onClick={() => {
              const conflict = rejectedDraft.current;
              const saved = conflict?.previousValue === committed.current
                ? conflict.savedQuantity ?? committed.current
                : committed.current;
              rejectedDraft.current = null;
              setDraft(String(saved));
              setError('');
            }}>
              Принять сохранённое
            </button>
          )}
        </>
      )}
    </>
  );
}
