import { useEffect, useId, useRef, useState, useSyncExternalStore, type InputHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import type { QuantityAddress } from '../appbox/editableCells';
import type { QuantityEditor } from '../appbox/quantityEditor';
import './AppBoxQuantityInput.css';

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'>;

export function AppBoxQuantityInput({ address, editor, busy, value, validate, onDraftChange, className = '', inputType = 'number', ...props }: InputProps & {
  address: QuantityAddress;
  editor: QuantityEditor;
  busy: boolean;
  value: number;
  validate?: (text: string) => string | undefined;
  onDraftChange?: (text: string | undefined) => void;
  inputType?: 'number' | 'range';
}) {
  const feedbackId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const label = props['aria-label'];
  const range = inputType === 'range';
  const [pointer, setPointer] = useState<{ left: number; top: number }>();
  const [justBlocked, setJustBlocked] = useState(false);
  const draft = useSyncExternalStore(editor.subscribe, () => editor.get(address));
  const setting = address.kind === 'order-minimum' || address.kind === 'transfer-minimum' ? address.kind : null;
  const receiverTarget = address.kind === 'transfer-condition';
  useEffect(() => {
    if (setting) return () => editor.detach({ kind: setting });
    if (receiverTarget) return () => editor.detach({ kind: 'transfer-condition', field: 'receiverPct' });
  }, [editor, setting, receiverTarget]);
  const blocked = !draft && (busy || justBlocked);
  const phase = draft?.phase;
  useEffect(() => {
    if ((range || setting) && phase === 'editing') inputRef.current?.focus({ preventScroll: true });
  }, [range, setting, phase]);
  const validation = phase === 'editing' && draft ? validate?.(draft.text) ||
    (draft.text === '' || !Number.isFinite(Number(draft.text)) || Number(draft.text) < 0
      ? 'Введите неотрицательное количество.' : '') : '';
  const pausedSetting = phase === 'lost' && (setting || receiverTarget);
  const feedback = phase === 'opening' ? 'Открываем поле…' : pausedSetting
    ? `${draft?.error} Сейчас действует ${value}.` : draft?.error;
  const error = Boolean(draft?.error || validation);
  const active = phase === 'editing' || phase === 'saving' || phase === 'lost';
  const displayed = active ? draft!.text : value;
  function open(reopen = false) {
    if (props.disabled || phase === 'opening' || (active && !reopen)) return;
    if (phase === 'error') editor.cancel(address);
    setJustBlocked(false);
    void editor.open(address, value).then(outcome => {
      const resumed = editor.get(address);
      if (reopen && resumed?.phase === 'editing') {
        onDraftChange?.(resumed.text === String(resumed.value) ? undefined : resumed.text);
        inputRef.current?.focus({ preventScroll: true });
      }
      if (outcome === 'busy') {
        setJustBlocked(true);
        // The SDK watch supplies subsequent state. This hint covers only the rejected request.
        window.setTimeout(() => setJustBlocked(false), 1000);
      }
    });
  }
  function cancel() {
    editor.cancel(address);
    onDraftChange?.(undefined);
  }
  function save() {
    if (phase !== 'editing' || validation || props.disabled) return;
    void editor.save(address).then(() => {
      if (!editor.get(address)) onDraftChange?.(undefined);
    });
  }
  return <>
    <span
      className={[
        'appbox-quantity', range && 'appbox-quantity-range', phase === 'lost' && 'appbox-quantity-lost',
      ].filter(Boolean).join(' ')}
      data-inline-escape={draft && phase !== 'saving' ? '' : undefined}
      onKeyDown={event => {
        if (event.key === 'Escape' && draft && phase !== 'saving' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
      onPointerMove={event => {
        if (blocked || !draft) setPointer({
          left: Math.min(event.clientX + 12, window.innerWidth - 116),
          top: event.clientY + 28 > window.innerHeight ? event.clientY - 30 : event.clientY + 15,
        });
      }}
      onPointerLeave={() => setPointer(undefined)}
      onBlur={event => {
        if (event.currentTarget.contains(event.relatedTarget) || (restoreRef.current && event.relatedTarget === restoreRef.current)) return;
        if (phase === 'opening') editor.detach(address);
        else if (phase === 'editing' && draft?.text === String(draft?.value)) cancel();
      }}
    >
      <input {...props}
        ref={inputRef}
        className={`input ${className}${blocked ? ' appbox-quantity-busy' : ''}`}
        type={phase === 'lost' ? 'text' : inputType}
        min={props.min ?? 0}
        step={props.step ?? 'any'}
        value={displayed}
        disabled={phase !== 'lost' && (props.disabled || (range && phase !== 'editing'))}
        readOnly={phase !== 'editing'}
        aria-valuetext={range && phase !== 'lost' ? `${displayed}%` : undefined}
        aria-busy={phase === 'opening' || phase === 'saving'}
        aria-description={blocked ? 'Редактируется' : undefined}
        aria-invalid={error}
        aria-describedby={[props['aria-describedby'], feedback || validation ? feedbackId : null].filter(Boolean).join(' ') || undefined}
        onClick={() => open()}
        onChange={event => {
          if (phase !== 'editing') return;
          const text = event.currentTarget.value;
          editor.change(address, text);
          onDraftChange?.(text === String(draft?.value) ? undefined : text);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && phase !== 'lost') {
            event.preventDefault();
            event.stopPropagation();
            if (phase === 'editing') save();
            else open();
          }
        }}
      />
      {range && phase !== 'lost' && <span aria-hidden="true">{displayed}%</span>}
      {range && !active && phase !== 'opening' && <button type="button" className="link" aria-label={`Изменить · ${label}`}
        disabled={props.disabled || blocked} onClick={() => open()}>Изменить</button>}
      {(phase === 'editing' || phase === 'saving') && <>
        <button type="button" className="appbox-quantity-action" aria-label={`Сохранить · ${label}`} title="Сохранить (Enter)"
          disabled={phase === 'saving' || Boolean(validation) || props.disabled} onClick={save}>✓</button>
        <button type="button" className="appbox-quantity-action" aria-label={`Отменить · ${label}`} title="Отменить (Esc)"
          disabled={phase === 'saving'} onClick={cancel}>×</button>
      </>}
      {phase === 'lost' && <>
        <button type="button" className="link" disabled={props.disabled} onClick={() => open(true)}>
          {pausedSetting ? 'Продолжить' : 'Открыть заново'}
        </button>
        <button type="button" className="link" onClick={cancel} aria-label={`Отменить · ${label}`}>Отменить</button>
      </>}
    </span>
    {(feedback || validation) && <small className={error ? 'danger-text' : ''} id={feedbackId} role={error ? 'alert' : 'status'}>
      {validation || feedback}
    </small>}
    {phase === 'editing' && draft?.previousText !== undefined && (
      <button type="button" className="link" ref={restoreRef} disabled={props.disabled}
        onBlur={event => {
          if (!inputRef.current?.parentElement?.contains(event.relatedTarget) && editor.get(address)?.previousText !== undefined)
            cancel();
        }}
        onClick={() => {
        const text = draft.previousText!;
        editor.change(address, text);
        onDraftChange?.(text);
        inputRef.current?.focus({ preventScroll: true });
      }}>Вернуть мой ввод</button>
    )}
    {blocked && pointer && createPortal(<span className="appbox-quantity-tooltip" style={pointer} role="tooltip">
      Редактируется
    </span>, document.body)}
  </>;
}
