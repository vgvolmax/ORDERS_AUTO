import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { stockStatusLabels } from '../../components/StatusBadge';
import { Alert, Button, Input, Select } from '../../components/ui';
import { VirtualTable, type VirtualColumn } from '../../components/VirtualTable';
import {
  invoiceHistoryStatuses, lastInvoiceHistoryDocuments, type InvoiceHistoryRecord, type InvoiceHistoryStatus,
} from '../../domain/invoiceHistory';
import {
  decodeInvoiceHistory, encodeInvoiceHistory, previewInvoiceHistory,
} from '../../domain/invoiceHistoryBackup';
import {
  parseInvoiceHistoryDate, summarizeInvoiceHistory, type InvoiceHistoryDetail, type InvoiceHistoryFilters, type InvoiceHistorySummary, type InvoiceHistoryView,
} from '../../domain/invoiceHistoryReport';
import { save } from '../../export/download';
import { fmtQty } from '../../format/numbers';
import { loadInvoiceHistory, restoreInvoiceHistory } from '../../persistence/invoiceHistory';

const labels: Record<InvoiceHistoryStatus, string> = { ...stockStatusLabels, unknown: 'Статус неизвестен' };
const outcomeLabels = { covered: 'Покрыто', full: 'Полный отказ', partial: 'Частичный отказ', removed: 'Сняли мы' };
const rankings = {
  belowMin: 'Отказы при остатке ниже MIN', share: 'Доля заказов с отказами',
  full: 'Полные отказы', partial: 'Частичные отказы', affectedOrders: 'Заказы с отказами', shortagePieces: 'Не выставлено, шт.',
};
type Ranking = keyof typeof rankings;
const date = (value: string) => new Date(value).toLocaleDateString('ru-RU');

export function InvoiceHistoryPanel({
  active = true,
  records, backupRecords, workspaceName, loading, readOnly = false, writeBlocked = false, saveRecovery, sessionTitle, onReload, onRefresh, onOpen,
  openingSession = false, openFeedback,
}: {
  active?: boolean;
  records: InvoiceHistoryRecord[];
  backupRecords: InvoiceHistoryRecord[];
  workspaceName?: string | undefined;
  loading: boolean;
  readOnly?: boolean;
  writeBlocked?: boolean;
  saveRecovery?: ReactNode;
  openingSession?: boolean;
  openFeedback?: ReactNode;
  sessionTitle: (record: InvoiceHistoryRecord) => string | undefined;
  onReload: () => void;
  onRefresh: (records: InvoiceHistoryRecord[]) => void;
  onOpen: (record: InvoiceHistoryRecord) => Promise<boolean>;
}) {
  const [view, setView] = useState<InvoiceHistoryView>('supplier');
  const [filters, setFilters] = useState<InvoiceHistoryFilters>({});
  const [dateInput, setDateInput] = useState({ from: '', to: '' });
  const [dateTouched, setDateTouched] = useState({ from: false, to: false });
  const [ranking, setRanking] = useState<Ranking>('belowMin');
  const [minimum, setMinimum] = useState('');
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [restore, setRestore] = useState<InvoiceHistoryRecord[] | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const identities = useMemo(() => ({
    suppliers: summarizeInvoiceHistory(records, 'supplier', {}).sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    skus: summarizeInvoiceHistory(records, 'sku', {}).sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true })),
  }), [records]);
  const summaries = useMemo(() => summarizeInvoiceHistory(records, view, filters)
    .filter((row) => row.orders >= Math.max(0, Number(minimum) || 0))
    .sort((a, b) => b[ranking] - a[ranking] || b.affectedOrders - a.affectedOrders ||
      b.orders - a.orders || a.name.localeCompare(b.name, 'ru', { numeric: true })), [records, view, filters, minimum, ranking]);
  const detail = summaries.find(({ key }) => key === detailKey);
  const from = parseInvoiceHistoryDate(dateInput.from);
  const to = parseInvoiceHistoryDate(dateInput.to);
  const reversed = Boolean(from && to && from > to);
  const dateErrors = {
    from: dateTouched.from && from === null ? 'Введите дату в формате ДД.ММ.ГГГГ.' : '',
    to: dateTouched.to && to === null ? 'Введите дату в формате ДД.ММ.ГГГГ.'
      : reversed ? 'Конец периода раньше начала.' : '',
  };
  const preview = restore ? previewInvoiceHistory(backupRecords, restore) : null;
  const unfinished = records.filter((record) => record.revisions.at(-1)?.kind !== 'closed');
  const openBreakdown = (row: InvoiceHistorySummary) => {
    if (filters.inn && filters.sku) setDetailKey(row.key);
    else if (view === 'supplier') {
      setFilters({ ...filters, inn: row.key });
      setView('sku');
    } else {
      setFilters({ ...filters, sku: row.key });
      setView('supplier');
    }
  };

  async function openFromDetails(record: InvoiceHistoryRecord, detailsKey: string) {
    if (sessionTitle(record) === undefined) {
      setDetailKey(null);
      await onOpen(record);
      return;
    }
    if (await onOpen(record)) setDetailKey((current) => current === detailsKey ? null : current);
  }

  const columns: VirtualColumn<InvoiceHistorySummary>[] = [
    { key: 'identity', header: view === 'supplier' ? 'Юрлицо поставщика' : 'Артикул', width: 'minmax(150px, 1.3fr)', sticky: true,
      render: (row) => <div className="invoice-identity">
        <button className="invoice-history-link" type="button" onClick={() => openBreakdown(row)}>{row.name}</button>
        <small>{view === 'supplier' ? `ИНН ${row.sublabel}` : row.sublabel}</small>
        <button className="invoice-history-link invoice-history-details" type="button"
          aria-label={`Открыть заказы: ${row.name}`} onClick={() => setDetailKey(row.key)}>Открыть</button>
      </div> },
    { key: 'share', header: 'Заказы с отказами', width: 'minmax(102px, .78fr)', className: 'num', render: (row) => <>
      <strong>{(row.share * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%</strong>
      <small>{fmtQty(row.affectedOrders)} из {fmtQty(row.orders)}</small>
    </> },
    { key: 'refusals', header: 'Отказы по позициям', width: 'minmax(114px, .85fr)', render: (row) =>
      <div className="invoice-identity">
        <small>Полных: <strong>{fmtQty(row.full)}</strong></small>
        <small>Частичных: <strong>{fmtQty(row.partial)}</strong></small>
      </div> },
    { key: 'missing', header: 'Не выставлено', width: 'minmax(108px, .85fr)', render: (row) =>
      <div className="invoice-identity">
        <strong>{Object.entries(row.shortage).map(([unit, qty]) => `${fmtQty(qty)} ${unit}`).join(' · ') || '—'}</strong>
        {view === 'supplier' && <small>Артикулов с отказами: {fmtQty(row.affectedSkus)}</small>}
      </div> },
    { key: 'status', header: 'Дефицит при отказе', width: 'minmax(150px, 1fr)', render: (row) =>
      <div className="invoice-identity">
        {invoiceHistoryStatuses.map((status) => row.stockCounts[status]
          ? <small key={status}>{labels[status]} · {fmtQty(row.stockCounts[status]!)}</small> : null)}
        {row.latestRefusal ? <small>Последний отказ · {date(row.latestRefusal)}</small> : '—'}
      </div> },
  ];

  async function download() {
    setError('');
    try {
      const all = await loadInvoiceHistory();
      const now = new Date().toISOString();
      save(new Blob([encodeInvoiceHistory(all, now)], { type: 'application/json' }), `invoice-history-${now.slice(0, 10)}.json`);
    } catch {
      setError('Не удалось скачать историю счетов.');
    }
  }

  async function readBackup(file: File) {
    if (readOnly || writeBlocked) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const incoming = decodeInvoiceHistory(await file.text());
      onRefresh(await loadInvoiceHistory());
      setRestore(incoming);
    } catch {
      setError('Не удалось прочитать резервную копию истории счетов.');
    } finally {
      setBusy(false);
    }
  }

  async function applyBackup() {
    if (!restore || readOnly || writeBlocked) return;
    setBusy(true);
    setError('');
    try {
      const result = await restoreInvoiceHistory(restore);
      onRefresh(await loadInvoiceHistory());
      setRestore(null);
      setNotice(`Восстановлено комплектов: ${result.added.length}. Повторов: ${result.duplicates}. Расхождений: ${result.conflicts.length}.`);
    } catch {
      setError('Не удалось восстановить историю. Повторите загрузку файла.');
    } finally {
      setBusy(false);
    }
  }

  if (!active) return null;

  return <section className="panel invoice-result invoice-history" aria-labelledby="invoice-history-heading">
    <div className="section-heading">
      <div>
        <h2 id="invoice-history-heading">История отказов по счетам</h2>
        {workspaceName && <p>Все доступные сессии пространства «{workspaceName}»</p>}
      </div>
      <div className="invoice-actions">
        <Button className="secondary" disabled={loading} onClick={onReload}>Обновить историю</Button>
        <Button className="secondary" onClick={() => void download()}>
          {workspaceName ? 'Скачать JSON текущей сессии' : 'Скачать всю историю JSON'}
        </Button>
        {!readOnly && <>
          <Button className="secondary" disabled={busy || writeBlocked} onClick={() => fileInput.current?.click()}>
            {workspaceName ? 'Восстановить в текущую сессию' : 'Восстановить из JSON'}
          </Button>
          <input ref={fileInput} hidden type="file" accept=".json,application/json" aria-label="Резервная копия истории"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void readBackup(file);
            }} />
        </>}
      </div>
    </div>
    {loading && <p role="status">Загружаем историю отказов…</p>}
    {notice && <Alert>{notice}</Alert>}
    {error && !restore && <Alert tone="danger">{error}</Alert>}
    <div className="invoice-actions" role="group" aria-label="Представление истории">
      <Button className={view === 'supplier' ? '' : 'secondary'} aria-pressed={view === 'supplier'} onClick={() => setView('supplier')}>Поставщики</Button>
      <Button className={view === 'sku' ? '' : 'secondary'} aria-pressed={view === 'sku'} onClick={() => setView('sku')}>Артикулы</Button>
    </div>
    <div className="invoice-filters">
      <label>Юрлицо<Select value={filters.inn ?? ''} onChange={(event) => setFilters({ ...filters, inn: event.target.value })}>
        <option value="">Все юрлица</option>
        {identities.suppliers.map(({ key, name }) => <option key={key} value={key}>{name} · {key}</option>)}
      </Select></label>
      <label>Артикул<Select value={filters.sku ?? ''} onChange={(event) => setFilters({ ...filters, sku: event.target.value })}>
        <option value="">Все артикулы</option>
        {identities.skus.map(({ key, name }) => <option key={key} value={key}>{name} · {key}</option>)}
      </Select></label>
      {(['from', 'to'] as const).map((field) => <label key={field}
        className="invoice-history-date">{field === 'from' ? 'С даты сверки' : 'По дату сверки'}
        <Input value={dateInput[field]} placeholder="ДД.ММ.ГГГГ" maxLength={10}
          aria-invalid={Boolean(dateErrors[field])} aria-describedby={dateErrors[field] ? `invoice-history-date-${field}` : undefined}
          onChange={(event) => {
            const input = event.target.value;
            const next = { ...dateInput, [field]: input };
            const nextFrom = parseInvoiceHistoryDate(next.from);
            const nextTo = parseInvoiceHistoryDate(next.to);
            setDateInput(next);
            if (nextFrom !== null && nextTo !== null && (!nextFrom || !nextTo || nextFrom <= nextTo)) {
              setFilters((current) => ({ ...current, from: nextFrom, to: nextTo }));
            }
          }}
          onBlur={() => setDateTouched((current) => ({ ...current, [field]: true }))} />
        {dateErrors[field] && <small id={`invoice-history-date-${field}`}>{dateErrors[field]}</small>}
      </label>)}
      <label>Статус дефицита<Select value={filters.status ?? ''} onChange={(event) =>
        setFilters({ ...filters, status: event.target.value as InvoiceHistoryStatus | '' })}>
        <option value="">Все статусы</option>
        {invoiceHistoryStatuses.map((status) => <option key={status} value={status}>{labels[status]}</option>)}
      </Select></label>
      <label>Ранжирование<Select value={ranking} onChange={(event) => setRanking(event.target.value as Ranking)}>
        {Object.entries(rankings).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select></label>
      <label>Минимум заказов<Input type="number" min="0" step="1" value={minimum} onChange={(event) => setMinimum(event.target.value)} /></label>
    </div>
    {!detail && openFeedback}
    <VirtualTable rows={summaries} columns={columns} getRowKey={(row) => row.key} maxHeight="min(55vh, 600px)"
      emptyMessage={records.length ? 'По выбранным условиям завершённых сверок нет.' : 'Завершите первую сверку, чтобы появилась история.'} />
    {unfinished.length > 0 && <details>
      <summary>Незавершённые сверки ({unfinished.length})</summary>
      <ul>{unfinished.map((record) => <li key={record.id}>
        <button type="button" className="invoice-history-link" disabled={openingSession} onClick={() => void onOpen(record)}>
          {lastInvoiceHistoryDocuments(record)?.supplier.name} · {record.orderIds.length} заказов · {date(record.revisions.at(-1)!.at)}
        </button>
      </li>)}</ul>
    </details>}
    {detail && <HistoryDetails summary={detail} sessionTitle={sessionTitle} openingSession={openingSession}
      openFeedback={openFeedback} onClose={() => setDetailKey(null)}
      onOpen={(record) => void openFromDetails(record, detail.key)} />}
    {detailKey !== null && !detail && <Dialog title="История сверки обновилась" onClose={() => setDetailKey(null)}>
      <p>В выбранной группе больше нет завершённых сверок. Актуальные сведения доступны в сводке.</p>
    </Dialog>}
    {!readOnly && restore && preview && <Dialog title="Восстановление истории" onClose={() => { if (!busy) setRestore(null); }} actions={<>
      {busy && saveRecovery}
      <Button className="secondary" disabled={busy} onClick={() => setRestore(null)}>Закрыть</Button>
      <Button disabled={busy || writeBlocked || !preview.added.length} onClick={() => void applyBackup()}>Добавить записи</Button>
    </>}>
      <p>Новых комплектов: {preview.added.length} · Повторов: {preview.duplicates} · Расхождений: {preview.conflicts.length}</p>
      {preview.conflicts.length > 0 && <Alert tone="warning">
        Комплекты с расхождениями будут пропущены.
        <ul>{preview.conflicts.map((supplier, index) => <li key={index}>{supplier}</li>)}</ul>
      </Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
    </Dialog>}
  </section>;
}

function HistoryDetails({ summary, sessionTitle, openingSession, openFeedback, onClose, onOpen }: {
  summary: InvoiceHistorySummary;
  sessionTitle: (record: InvoiceHistoryRecord) => string | undefined;
  openingSession: boolean;
  openFeedback: ReactNode;
  onClose: () => void;
  onOpen: (record: InvoiceHistoryRecord) => void;
}) {
  const columns: VirtualColumn<InvoiceHistoryDetail>[] = [
    { key: 'order', header: 'Заказ', width: 'minmax(140px, 1fr)', render: ({ order, record, revision }) =>
      <div className="invoice-identity">
        {sessionTitle(record) ? <>
          <strong>{order.branch}</strong>
          <button type="button" className="invoice-history-link" disabled={openingSession} onClick={() => onOpen(record)}>
            Открыть сессию «{sessionTitle(record)}»
          </button>
        </> : <button type="button" className="invoice-history-link" disabled={openingSession} onClick={() => onOpen(record)}>{order.branch}</button>}
        <small>{revision.supplier.name} · ИНН {revision.supplier.inn}</small>
        <small>{order.exportedAt ? date(order.exportedAt) : `Сверка ${date(revision.at)}`}</small>
      </div> },
    { key: 'item', header: 'Артикул', width: 'minmax(100px, .8fr)', render: ({ position }) =>
      <div className="invoice-identity"><strong>{position.article || position.skuCode}</strong><small>{position.name}</small></div> },
    { key: 'qty', header: 'Заказано / в счетах', width: '110px', className: 'num',
      render: ({ position }) => `${fmtQty(position.requested)} / ${fmtQty(position.invoiced)} ${position.unit ?? ''}` },
    { key: 'outcome', header: 'Результат', width: 'minmax(126px, .8fr)', render: ({ position }) =>
      <div className="invoice-identity">
        <strong>{outcomeLabels[position.outcome]}</strong>
        {position.refusalAt && <small>{labels[position.stockStatus]} · {date(position.refusalAt)}</small>}
        {position.reason === 'confirmed' && <small>Подтвердил поставщик</small>}
      </div> },
    { key: 'files', header: 'Счета комплекта', width: 'minmax(150px, 1fr)', render: ({ revision, record }) =>
      <div className="invoice-identity">
        {revision.documents.length ? revision.documents.map((file, index) =>
          <button type="button" key={index} className="invoice-history-link" onClick={() =>
            save(new Blob([Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))]), file.name)}>
            {file.name}
          </button>) : <small>Без счёта</small>}
        {record.revisions.filter(({ kind }) => kind === 'closed').length > 1 &&
          <small>Версий сверки: {record.revisions.filter(({ kind }) => kind === 'closed').length}</small>}
      </div> },
  ];
  return <Dialog title={`Заказы · ${summary.name}`} size="wide" onClose={onClose}>
    {openFeedback}
    <VirtualTable rows={summary.details} columns={columns}
      getRowKey={({ record, position }) => JSON.stringify([record.id, position.key])} maxHeight="min(57vh, 600px)" />
  </Dialog>;
}
