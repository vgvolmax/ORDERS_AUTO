import { useState, type ReactNode } from 'react';
import { useAppBoxDraft } from '../../app/useAppBoxDraft';
import { useBeforeUnloadWarning } from '../../app/useBeforeUnloadWarning';
import { Dialog } from '../../components/Dialog';
import { StatusBadge } from '../../components/StatusBadge';
import { Alert, Button, Input, Select } from '../../components/ui';
import { VirtualTable, type VirtualColumn } from '../../components/VirtualTable';
import {
  historyDefaultQuantity, historyGroupNeedsReview, type HistoryDecision, type HistoryPositionGroup,
  type InvoiceHistoryOrder,
} from '../../domain/invoiceHistory';
import { validSupplierInn } from '../../domain/invoiceHistoryBackup';
import { fmtQty } from '../../format/numbers';

interface Entry {
  group: HistoryPositionGroup;
  line: HistoryPositionGroup['lines'][number];
}

export function CloseInvoiceHistoryDialog({ groups, previous, initialName, initialInn, innReadOnly, unverifiedFileNames, confirmations, noDocuments, busy, unavailable, saveRecovery, onClose, onSave, onConfirm }: {
  groups: HistoryPositionGroup[];
  previous: readonly InvoiceHistoryOrder[];
  initialName: string;
  initialInn: string;
  innReadOnly: boolean;
  unverifiedFileNames: string[];
  confirmations: ReadonlyMap<string, { at: string }>;
  noDocuments: boolean;
  busy: boolean;
  unavailable?: string | undefined;
  saveRecovery?: ReactNode;
  onClose: () => void;
  onSave: (supplier: { name: string; inn: string }, decisions: ReadonlyMap<string, HistoryDecision>) => Promise<void>;
  onConfirm: (supplier: { name: string; inn: string }, keys: string[]) => Promise<void>;
}) {
  const [initialParty] = useState({ name: initialName, inn: initialInn });
  const [name, setName] = useState(initialName);
  const [inn, setInn] = useState(initialInn);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');
  const [decisions, setDecisions] = useState(new Map<string, HistoryDecision>());
  const dirty = name !== initialParty.name || inn !== initialParty.inn || verified || decisions.size > 0;
  useAppBoxDraft(dirty, onClose);
  useBeforeUnloadWarning(dirty);
  const disabled = busy || Boolean(unavailable);
  const oldLines = new Map(previous.flatMap((order) => order.positions).map((line) => [line.key, line]));
  const rows = groups.filter(historyGroupNeedsReview).flatMap((group) => group.lines.map((line) => ({ group, line })));

  function defaultDecision({ group, line }: Entry): HistoryDecision {
    const defaults = historyDefaultQuantity(group, line.requested);
    const old = oldLines.get(line.key);
    return {
      qty: defaults === null ? (old ? String(Math.min(old.invoiced, line.requested)) : '') : String(defaults),
      reason: confirmations.has(line.key) ? 'confirmed'
        : old?.reason === 'buyer' && (defaults ?? old.invoiced) === 0 ? 'buyer'
        : old?.reason === 'confirmed' || noDocuments ? 'confirmed' : 'closed',
    };
  }

  function getDecision(entry: Entry) {
    return decisions.get(entry.line.key) ?? defaultDecision(entry);
  }

  function update(entry: Entry, change: Partial<HistoryDecision>) {
    setDecisions((before) => {
      const key = entry.line.key;
      const defaults = defaultDecision(entry);
      const decision = { ...(before.get(key) ?? defaults), ...change };
      const next = new Map(before);
      if (decision.qty === defaults.qty && decision.reason === defaults.reason) next.delete(key);
      else next.set(key, decision);
      return next;
    });
  }

  const columns: VirtualColumn<Entry>[] = [
    { key: 'item', header: 'Артикул и заказ', width: 'minmax(150px, 1.1fr)', render: ({ group, line }) =>
      <div className="invoice-identity"><strong>{group.article || group.skuCode}</strong><small>{line.branch} · {group.name}</small></div> },
    { key: 'available', header: 'В счетах всего', width: '95px', className: 'num',
      render: ({ group }) => group.available === null ? 'Уточните' : fmtQty(group.available) },
    { key: 'requested', header: 'Заказано', width: '85px', className: 'num', render: ({ line }) => fmtQty(line.requested) },
    { key: 'allocated', header: 'Выставлено', width: '95px', render: (entry) =>
      historyDefaultQuantity(entry.group, entry.line.requested) === null
        ? <Input inputMode="decimal" aria-label={`Выставлено ${entry.group.article || entry.group.skuCode} · ${entry.line.branch}`}
            disabled={disabled} value={getDecision(entry).qty} onChange={(event) => update(entry, { qty: event.target.value })} />
        : fmtQty(historyDefaultQuantity(entry.group, entry.line.requested) ?? 0) },
    { key: 'deficit', header: 'Дефицит сейчас', width: '124px', render: ({ line }) => line.stockStatus === 'unknown'
      ? 'Нет данных' : <StatusBadge status={line.stockStatus} /> },
    { key: 'reason', header: 'Основание', width: 'minmax(155px, 1fr)', render: (entry) =>
      <Select aria-label={`Основание ${entry.group.article || entry.group.skuCode} · ${entry.line.branch}`}
        disabled={disabled} value={getDecision(entry).reason} onChange={(event) => update(entry, {
          reason: event.target.value as HistoryDecision['reason'],
        })}>
        <option value="closed" disabled={noDocuments}>Не выставлено</option>
        <option value="confirmed">Подтвердил поставщик</option>
        <option value="buyer">Сняли мы</option>
      </Select> },
  ];

  const newConfirmations = rows.filter((entry) =>
    decisions.get(entry.line.key)?.reason === 'confirmed' && !confirmations.has(entry.line.key)
    && oldLines.get(entry.line.key)?.reason !== 'confirmed');

  async function submit(onlyConfirmations = false) {
    if (disabled) return;
    setError('');
    if (!name.trim() || !validSupplierInn(inn.trim())) {
      setError('Укажите название контрагента и ИНН из 10 или 12 цифр.');
      return;
    }
    if (unverifiedFileNames.length && !verified) {
      setError('Сверьте ИНН в перечисленных счетах и подтвердите проверку.');
      return;
    }
    try {
      const party = { name: name.trim(), inn: inn.trim() };
      if (onlyConfirmations) await onConfirm(party, newConfirmations.map(({ line }) => line.key));
      else await onSave(party, new Map(rows.map((entry) => [entry.line.key, getDecision(entry)])));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось сохранить сверку.');
    }
  }

  return <Dialog title="Завершить сверку" size="wide" onClose={() => { if (!busy) onClose(); }} actions={<>
    {busy && saveRecovery}
    <Button className="secondary" onClick={onClose} disabled={busy}>Отмена</Button>
    {!noDocuments && newConfirmations.length > 0 && <Button className="secondary" onClick={() => void submit(true)} disabled={disabled}>
      Зафиксировать подтверждённые отказы
    </Button>}
    <Button onClick={() => void submit()} disabled={disabled}>{busy ? 'Сохраняем…' : 'Сохранить итог'}</Button>
  </>}>
    <p>{noDocuments
      ? 'Зафиксируйте отказ поставщика по заказам, на которые он не выставит ни одного счёта.'
      : 'Убедитесь, что собраны все счета и их выставил один контрагент. При частичном покрытии распределите выставленное количество по заказам.'}</p>
    <div className="invoice-filters invoice-party-fields">
      <label className="invoice-party-name">Контрагент в счёте
        <Input value={name} title={name || undefined} disabled={disabled} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="invoice-party-inn">ИНН поставщика<Input value={inn} inputMode="numeric" maxLength={12}
        disabled={disabled} readOnly={innReadOnly}
        onChange={(event) => { setInn(event.target.value); setVerified(false); }} /></label>
    </div>
    {unverifiedFileNames.length > 0 && <div className="invoice-manual-issuer">
      <p>Сверьте ИНН поставщика в этих счетах:</p>
      <ul>{unverifiedFileNames.map((name, index) => <li key={index}>{name}</li>)}</ul>
      <label className="checkbox-control">
        <input type="checkbox" checked={verified} disabled={disabled}
          onChange={(event) => { setVerified(event.target.checked); setError(''); }} />
        ИНН поставщика совпадает во всех счетах
      </label>
    </div>}
    {rows.length > 0 && <VirtualTable rows={rows} columns={columns} getRowKey={({ line }) => line.key} maxHeight="min(42vh, 420px)" />}
    {!noDocuments && newConfirmations.length > 0 && <p>При ожидании других счетов можно зафиксировать подтверждённые отказы отдельно. В сводку попадёт итог завершённой сверки.</p>}
    {(unavailable || error) && <Alert tone="danger">{unavailable || error}</Alert>}
  </Dialog>;
}
