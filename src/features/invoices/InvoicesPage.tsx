import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { InvoiceSourceChangedError, type InvoiceOrder, type InvoiceOrderBasis } from '../../app/invoiceOrders';
import { useBeforeUnloadWarning } from '../../app/useBeforeUnloadWarning';
import { BrandIcon } from '../../components/BrandIcon';
import { Dialog } from '../../components/Dialog';
import { VirtualTable, type VirtualColumn } from '../../components/VirtualTable';
import { Alert, Button, EmptyState, SearchInput, Select } from '../../components/ui';
import {
  buildInvoiceAdjustments,
  compareInvoice,
  type InvoiceItem,
} from '../../domain/invoices';
import { stockStatusSeverity } from '../../domain/demand';
import {
  buildHistoryOrders, historyOrderKey, invoiceHistoryConfirmations, invoiceHistoryOverlaps, lastClosedInvoiceHistory,
  lastInvoiceHistoryDocuments, prepareHistoryPositions,
  type ClosedInvoiceHistory, type ConfirmedInvoiceHistory, type HistoryDecision, type InvoiceHistoryRecord,
} from '../../domain/invoiceHistory';
import { normalizeKey } from '../../domain/normalize';
import { supplierKey } from '../../domain/supplierPool';
import type { StockStatus } from '../../domain/types';
import {
  appendInvoiceHistory, inspectInvoiceHistoryForExport, loadInvoiceHistory, loadInvoiceHistoryOverview, openInvoiceHistorySession,
} from '../../persistence/invoiceHistory';
import { moneyProduct, moneySum } from '../../domain/money';
import { fmtQty, money } from '../../format/numbers';
import {
  InvoiceSheetsRequiredError,
  parseInvoiceWorkbook,
  selectInvoiceSheets,
  type ParsedInvoiceSheet,
} from '../../import/invoiceParser';
import { CloseInvoiceHistoryDialog } from './CloseInvoiceHistoryDialog';
import { InvoiceHistoryPanel } from './InvoiceHistoryPanel';
import { archiveInvoiceFile, openArchivedInvoiceFile, type ArchivedInvoiceFile } from './invoiceHistoryFiles';
import { InvoiceSheets } from './InvoiceSheets';
import {
  InvoiceResults,
  type InvoiceAction,
  type InvoiceResult,
} from './InvoiceResults';
import { useInvoiceOrders } from './useInvoiceOrders';
import './InvoicesPage.css';

type EligibleOrder = InvoiceOrder;
type SheetChoice = { sheets: ParsedInvoiceSheet[]; selectedNames: string[] };
type InvoiceFile = { id: string; name: string } & (
  | { status: 'failed'; error: string }
  | ({ status: 'selecting'; bytes: Uint8Array<ArrayBuffer> } & SheetChoice)
  | ArchivedInvoiceFile
);
type Comparison = InvoiceResult & { scope: string; fileVersion: string };

type LoadedHistory = {
  id: string;
  revision: number;
  files: ReadonlyMap<string, string>;
  removedFiles: ReadonlySet<string>;
};

function documentRevision(record: InvoiceHistoryRecord | undefined): number {
  const latest = lastInvoiceHistoryDocuments(record);
  return record && latest ? record.revisions.lastIndexOf(latest) + 1 : 0;
}

function loadedHistoryFiles(record: InvoiceHistoryRecord, files: readonly InvoiceFile[]): LoadedHistory {
  return {
    id: record.id, revision: documentRevision(record),
    files: new Map(files.map((file) => [file.id, fileSelection(file)])), removedFiles: new Set(),
  };
}

function fileSelection(file: InvoiceFile): string {
  const sheets = file.status === 'ready' ? file.sheetChoice?.selectedNames
    : file.status === 'selecting' ? file.selectedNames : undefined;
  return JSON.stringify([file.status, sheets && [...sheets].sort()]);
}

async function readInvoiceFile(file: File, id: string, isCurrent: () => boolean): Promise<InvoiceFile | null> {
  const info = { id, name: file.name };
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    if (!/\.xlsx?$/i.test(file.name)) throw new Error('Выберите счёт в формате .xlsx или .xls.');
    const buffer = await file.arrayBuffer();
    if (!isCurrent()) return null;
    bytes = new Uint8Array(buffer);
    return { ...info, status: 'ready', bytes, data: parseInvoiceWorkbook(buffer) };
  } catch (failure) {
    if (bytes && failure instanceof InvoiceSheetsRequiredError)
      return { ...info, status: 'selecting', bytes, sheets: failure.sheets, selectedNames: [] };
    return { ...info, status: 'failed', error: failure instanceof Error ? failure.message : 'Не удалось прочитать счёт.' };
  }
}
type Confirmation = { message: string; label: string; run: () => void; title?: string };

const noOrders: readonly string[] = [];
const noHistory: InvoiceHistoryRecord[] = [];
const overlapMessage = 'Часть заказов входит в другой комплект сверки. Откройте его из истории.';
const sameInvoiceBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
const noDemand: readonly { skuCode: string; branch: string; purchaseStatus: StockStatus }[] = [];
const stockKey = (branch: string, skuCode: string) => JSON.stringify([normalizeKey(branch), skuCode]);

export type InvoiceDraftSelection = {
  sourceId: string;
  orderIds: readonly string[];
  basis: InvoiceOrderBasis;
  comparing: boolean;
  hasFiles: boolean;
  hasUnsavedFiles: boolean;
};

export function InvoicesPage({
  initialOrderIds = noOrders,
  initialSourceId,
  onDirtyChange,
  onDraftSelection,
  active = true,
  saveRecovery,
  initialHistory = false,
}: {
  initialOrderIds?: readonly string[];
  initialSourceId?: string | undefined;
  onDirtyChange?: (dirty: boolean) => void;
  onDraftSelection?: (selection: InvoiceDraftSelection | null) => void;
  active?: boolean;
  saveRecovery?: ReactNode;
  initialHistory?: boolean;
}) {
  const [basisSelection, setBasisSelection] = useState<{ value: InvoiceOrderBasis; historyId?: string }>({ value: 'preferred' });
  const [records, setRecords] = useState(noHistory);
  const [selectedIds, setSelectedIds] = useState(() => [...new Set(initialOrderIds)]);
  const basisForSource = (id: string) => {
    const key = historyOrderKey(id, selectedIds);
    const record = records.find(({ id }) => id === key);
    if (basisSelection.historyId !== key && record?.revisions.some(({ kind }) => kind === 'reopened') &&
      !lastInvoiceHistoryDocuments(record)?.documents.length) return record.basis;
    return basisSelection.value;
  };
  const {
    sources, sourceId, selectSource, orders, skuCodes, currentDemand = noDemand,
    loading, error, historyError, historyReadOnly = false, historyWorkspace, historyBlocked,
    pendingRecalculation, transferSaving, verifySource,
  } = useInvoiceOrders(initialSourceId, basisForSource);
  const basis = basisForSource(sourceId);
  const currentSource = sourceId === sources[0]?.id;
  const [view, setView] = useState<'compare' | 'history'>(initialHistory ? 'history' : 'compare');
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof loadInvoiceHistoryOverview>> | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [overviewReload, setOverviewReload] = useState(0);
  const [recordsError, setRecordsError] = useState('');
  const [openingSession, setOpeningSession] = useState<string | null>(null);
  const [sessionOpenFailed, setSessionOpenFailed] = useState(false);
  const sessionOpening = useRef(false);
  const [closing, setClosing] = useState<{
    orders: readonly EligibleOrder[];
    rows: ReturnType<typeof compareInvoice>;
    scope: string;
    fileVersion: string;
    comparison: Comparison | null;
  } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyNotice, setHistoryNotice] = useState('');
  const [loadedHistory, setLoadedHistory] = useState<LoadedHistory | null>(null);
  const [resume, setResume] = useState<InvoiceHistoryRecord | null>(null);
  const [inputsOpen, setInputsOpen] = useState(true);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const archiveNotice = useRef<HTMLDivElement>(null);
  const focusArchiveNotice = useRef(false);
  const focusResult = useRef(false);
  const [orderQuery, setOrderQuery] = useState('');
  const [orderStatus, setOrderStatus] = useState('all');
  const [files, setFiles] = useState<InvoiceFile[]>([]);
  const [reading, setReading] = useState(false);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [exportedDraft, setExportedDraft] = useState<Comparison | null>(null);
  const [invalidated, setInvalidated] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [action, setAction] = useState('');
  const [actionError, setActionError] = useState('');
  const hasEdits = Boolean(
    comparison && comparison !== exportedDraft &&
    (comparison.drafts.size || comparison.mode === 'order'),
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const replacement = useRef<string | null>(null);
  const fileSequence = useRef(0);
  const actionSequence = useRef(0);

  const selectedOrders = useMemo(() => {
    const ids = new Set(selectedIds);
    return orders.filter((order) => ids.has(order.id));
  }, [orders, selectedIds]);
  const supplier = selectedOrders[0]?.supplier;
  const latestSupplier = useRef(supplier);
  if (supplier) latestSupplier.current = supplier;
  const completeSelection =
    !loading &&
    !error &&
    selectedOrders.length > 0 &&
    selectedOrders.length === selectedIds.length &&
    selectedOrders.every((order) => order.supplier === supplier);
  const context = JSON.stringify([sourceId, supplier ?? (selectedIds.length ? latestSupplier.current : null)]);
  const scope = useMemo(
    () => completeSelection ? orderFingerprint(sourceId, selectedOrders, skuCodes) : null,
    [completeSelection, sourceId, selectedOrders, skuCodes],
  );
  const waitingForComparisonOrders = (pendingRecalculation || transferSaving) && scope === null;
  const historyId = historyOrderKey(sourceId, selectedIds);
  const selectedSet = new Set(selectedIds);
  const hasOverlap = (history: readonly InvoiceHistoryRecord[]) => invoiceHistoryOverlaps(history, sourceId, historyId, selectedSet);
  const overlappingHistory = hasOverlap(records);
  const activeRecord = records.find(({ id }) => id === historyId);
  const saved = lastClosedInvoiceHistory(activeRecord);
  const confirmations = useMemo(() => invoiceHistoryConfirmations(activeRecord), [activeRecord]);
  const closed = activeRecord?.revisions.at(-1)?.kind === 'closed';
  const hasArchivedFiles = Boolean(lastInvoiceHistoryDocuments(activeRecord)?.documents.length);
  const needsArchivedFiles = (record: InvoiceHistoryRecord | undefined) => Boolean(record &&
    (lastInvoiceHistoryDocuments(record)?.documents.length || loadedHistory?.id === historyId) &&
    (loadedHistory?.id !== historyId || loadedHistory.revision !== documentRevision(record)));
  const pendingArchivedFiles = needsArchivedFiles(activeRecord);
  const archiveCleared = Boolean(saved) && loadedHistory?.id === historyId && !pendingArchivedFiles &&
    loadedHistory.files.size > 0 && loadedHistory.files.size === loadedHistory.removedFiles.size;
  useLayoutEffect(() => {
    if (!pendingArchivedFiles || !focusArchiveNotice.current) return;
    focusArchiveNotice.current = false;
    archiveNotice.current?.focus();
  }, [pendingArchivedFiles]);
  const stockStatus = useMemo(() => new Map(currentDemand.map((line) => [
    stockKey(line.branch, line.skuCode), line.purchaseStatus,
  ])), [currentDemand]);
  const currentDeficits = useMemo(() => {
    const result = new Map<string, StockStatus>();
    const include = (sku: string, status: StockStatus) => {
      const before = result.get(sku);
      if (!before || stockStatusSeverity[status] > stockStatusSeverity[before]) result.set(sku, status);
    };
    const ordered = new Set<string>();
    for (const order of selectedOrders) {
      for (const { skuCode, orderQty } of order.lines) {
        if (orderQty <= 0) continue;
        ordered.add(skuCode);
        const status = stockStatus.get(stockKey(order.branch, skuCode));
        if (status) include(skuCode, status);
      }
    }
    for (const line of currentDemand) {
      if (!ordered.has(line.skuCode)) include(line.skuCode, line.purchaseStatus);
    }
    return result;
  }, [currentDemand, selectedOrders, stockStatus]);
  const readyFiles = files.filter((file) => file.status === 'ready');
  const savedParty = lastInvoiceHistoryDocuments(activeRecord)?.supplier;
  const issuerInns = [...new Set(readyFiles.flatMap(({ data }) => data.issuerInns ?? []))];
  const detectedInn = issuerInns.length === 1 ? issuerInns[0] : undefined;
  const mismatchedIssuer = Boolean(savedParty && issuerInns.some((inn) => inn !== savedParty.inn));
  const issuerError = issuerInns.length > 1
    ? 'В комплекте счета с разными ИНН поставщиков. Удалите счета другого юрлица или выберите нужные листы.'
    : mismatchedIssuer
      ? `ИНН в счёте отличается от ИНН сохранённой сверки (${savedParty?.inn}). Загрузите счёт этого контрагента.`
      : '';
  const unverifiedFiles = readyFiles.filter(({ data }) => !data.issuerInns?.length || data.unverifiedIssuer);
  const failedFiles = files.filter((file) => file.status === 'failed').length;
  const pendingFiles = files.length - readyFiles.length - failedFiles;
  const skippedRows = readyFiles.reduce((total, file) => total + (file.data.skippedRows ?? 0), 0);
  const fileVersion = JSON.stringify(readyFiles.map((file) => [file.id, file.sheetChoice?.selectedNames]));
  const canCompare = !reading && pendingFiles === 0 && readyFiles.length > 0 && !issuerError;
  const incomplete = reading || failedFiles > 0 || pendingFiles > 0 || skippedRows > 0;
  const visibleComparison =
    comparison && scope !== null && comparison.scope === scope && comparison.fileVersion === fileVersion && !invalidated && !issuerError
      ? comparison
      : null;
  const activeClosing = closing && closing.scope === scope && closing.fileVersion === fileVersion &&
    closing.comparison === visibleComparison &&
    !closed && !historyReadOnly && !historyBlocked && !incomplete && !pendingArchivedFiles && !overlappingHistory ? closing : null;
  const closingError = historyBlocked ?? (historyReadOnly ? 'История сверки доступна только для просмотра.'
    : overlappingHistory ? overlapMessage
    : 'Состав сверки изменился. Закройте окно и повторите сверку.');
  const closingGroups = useMemo(() => closing && prepareHistoryPositions(
    closing.orders, closing.rows, (branch, skuCode) => stockStatus.get(stockKey(branch, skuCode)) ?? 'unknown',
  ), [closing, stockStatus]);
  useEffect(() => {
    let alive = true;
    void loadInvoiceHistory().then((history) => { if (alive) setRecords(history); })
      .catch(() => { if (alive) setRecordsError('Не удалось прочитать историю счетов.'); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!active || view !== 'history') return;
    const load = new AbortController();
    let pending = false;
    let team = false;
    const refresh = async (initial = false) => {
      if (pending || load.signal.aborted || (!initial && (!team || document.visibilityState === 'hidden'))) return;
      pending = true;
      if (initial) {
        setOverviewLoading(true);
        setRecordsError('');
      }
      try {
        const result = await loadInvoiceHistoryOverview(load.signal, initial);
        if (load.signal.aborted) return;
        team = Boolean(result.workspace?.sessions);
        setOverview(result);
        if (!result.workspace) setRecords(result.records);
        else if (result.currentRecords) setRecords(result.currentRecords);
        setOverviewError('');
      } catch {
        if (!load.signal.aborted)
          setOverviewError('Историю сессий не удалось обновить. Повторите загрузку сводки.');
      } finally {
        pending = false;
        if (initial && !load.signal.aborted) setOverviewLoading(false);
      }
    };
    void refresh(true);
    const timer = window.setInterval(() => void refresh(), 5000);
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    return () => {
      load.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [active, view, overviewReload]);

  useEffect(() => {
    if (!resume || sourceId !== resume.sourceId || loading || reading) return;
    setResume(null);
    if (resume.id !== historyId) return;
    if (!completeSelection) {
      setActionError('Исходный состав заказа недоступен. Сохранённые счета и итоги можно скачать из истории.');
      return;
    }
    const previousArchiveFiles = loadedHistory?.files;
    const current = ++fileSequence.current;
    const archivedFiles = (lastInvoiceHistoryDocuments(resume)?.documents ?? []).map((file, index): InvoiceFile => {
      const id = `${current}:${index}`;
      try {
        return openArchivedInvoiceFile(file, id);
      } catch {
        return { id, name: file.name, status: 'failed', error: 'Сохранённый счёт не прочитан. Замените файл или удалите его из комплекта.' };
      }
    });
    setFiles((existing) => [...archivedFiles, ...existing.filter((file) =>
      !previousArchiveFiles?.has(file.id) && (file.status === 'failed' || !archivedFiles.some((archived) =>
        archived.status !== 'failed' && sameInvoiceBytes(archived.bytes, file.bytes))))]);
    setLoadedHistory(loadedHistoryFiles(resume, archivedFiles));
    setActionError(archivedFiles.some(({ status }) => status === 'failed')
      ? 'Не удалось открыть сохранённые счета. Скачайте их из истории и загрузите полный комплект вручную.' : '');
  }, [resume, sourceId, historyId, loading, reading, completeSelection]);

  useLayoutEffect(() => {
    if (!visibleComparison || !focusResult.current) return;
    focusResult.current = false;
    resultHeading.current?.focus({ preventScroll: true });
    resultHeading.current?.scrollIntoView?.({ block: 'start' });
  }, [visibleComparison]);
  const latest = useRef({ context, scope, historyId, activeClosing });
  useLayoutEffect(() => {
    if (latest.current.context !== context) discardFile();
    latest.current = { context, scope, historyId, activeClosing };
  }, [context, scope, historyId, activeClosing]);
  useLayoutEffect(() => {
    if (comparison && comparison.scope !== scope && !waitingForComparisonOrders)
      setInvalidated(true);
  }, [comparison, scope, waitingForComparisonOrders]);
  useEffect(() => () => {
    fileSequence.current++;
    actionSequence.current++;
  }, []);
  useLayoutEffect(() => {
    onDirtyChange?.(hasEdits);
    return () => onDirtyChange?.(false);
  }, [hasEdits, onDirtyChange]);
  const fileSelections = useMemo(() => new Map(files.map((file) => [file.id, fileSelection(file)])), [files]);
  const archivedFilesEdited = loadedHistory !== null &&
    [...loadedHistory.files].some(([id, selection]) => fileSelections.get(id) !== selection);
  const hasUnsavedFiles = reading || archivedFilesEdited ||
    files.some(({ id }) => !loadedHistory?.files.has(id));
  useBeforeUnloadWarning(hasEdits || hasUnsavedFiles);

  useLayoutEffect(() => {
    onDraftSelection?.({
      sourceId, orderIds: selectedIds, basis, comparing: view === 'compare', hasFiles: reading || files.length > 0, hasUnsavedFiles,
    });
  }, [sourceId, selectedIds, basis, view, reading, files.length, hasUnsavedFiles, onDraftSelection]);
  useLayoutEffect(() => () => onDraftSelection?.(null), [onDraftSelection]);

  const normalizedOrderQuery = orderQuery.trim().toLocaleLowerCase('ru-RU');
  const visibleOrders = orders.filter((order) => {
    const matchesQuery = [order.supplier, order.branch].some((value) =>
      value.toLocaleLowerCase('ru-RU').includes(normalizedOrderQuery),
    );
    return matchesQuery &&
      (orderStatus === 'all' || (orderStatus === 'exported' ? order.exported : order.reviewed));
  });
  const hiddenSelection = selectedOrders.length -
    visibleOrders.filter((order) => selectedSet.has(order.id)).length;
  const selectionUnavailable = !loading && selectedIds.length > 0 && !completeSelection;

  function cancelAction() {
    actionSequence.current++;
    setAction('');
    setActionError('');
  }

  function resetComparison() {
    cancelAction();
    setComparison(null);
    setExportedDraft(null);
    setInvalidated(false);
    setHistoryNotice('');
    setInputsOpen(true);
  }

  function discardFile() {
    fileSequence.current++;
    setFiles([]);
    setReading(false);
    setDuplicateCount(0);
    setLoadedHistory(null);
  }

  function withConfirmation(message: string, label: string, run: () => void) {
    if (hasEdits) setConfirmation({ message, label, run });
    else run();
  }

  function discardInvoiceDraft(message: string, label: string, run: () => void) {
    if (reading || files.length) setConfirmation({ message, label, run, title: 'Удалить счета из черновика?' });
    else withConfirmation(message, label, run);
  }

  function changeSource(nextSourceId: string) {
    if (nextSourceId === sourceId) return;
    discardInvoiceDraft(
      'При смене сеанса выбранные заказы, счёт и ручные правки корректировки будут сброшены.',
      'Сменить сеанс',
      () => {
        resetComparison();
        discardFile();
        setSelectedIds([]);
        setOrderQuery('');
        setOrderStatus('all');
        selectSource(nextSourceId);
      },
    );
  }

  function changeSelection(ids: string[], clear = false) {
    if (!clear && ids.length === selectedSet.size && ids.every((id) => selectedSet.has(id))) return;
    const removesOrders = ids.length === 0;
    const discardsFiles = removesOrders || loadedHistory !== null;
    (discardsFiles ? discardInvoiceDraft : withConfirmation)(
      removesOrders ? 'Выбранные заказы, счета и ручные правки будут удалены из черновика.'
        : discardsFiles ? 'При изменении состава заказов счета и ручные правки этого комплекта будут удалены из черновика.'
        : 'Изменение состава заказов сбросит результат сверки и ручные правки корректировки.',
      clear ? 'Очистить сверку' : removesOrders ? 'Снять выбор' : 'Изменить выбор',
      () => {
        resetComparison();
        if (discardsFiles) discardFile();
        setSelectedIds(ids);
      },
    );
  }

  function toggleOrder(order: EligibleOrder) {
    if (supplier && order.supplier !== supplier) return;
    changeSelection(
      selectedSet.has(order.id)
        ? selectedIds.filter((id) => id !== order.id)
        : [...selectedIds, order.id],
    );
  }

  async function addInvoices(incoming: File[], replaceId: string | null) {
    if (reading || historyBusy || !incoming.length) return;
    const current = ++fileSequence.current;
    const isCurrent = () => fileSequence.current === current && latest.current.context === context;
    cancelAction();
    setReading(true);
    const parsed = await Promise.all(incoming.map((file, index) => readInvoiceFile(file, `${current}:${index}`, isCurrent)));
    if (!isCurrent()) return;
    const next = files.filter(({ id }) => id !== replaceId);
    let duplicates = 0;
    for (const file of parsed) {
      if (!file) continue;
      if (file.status !== 'failed' && next.some((existing) =>
        existing.status !== 'failed' && sameInvoiceBytes(existing.bytes, file.bytes))) {
        duplicates++;
      } else next.push(file);
    }
    setFiles(next);
    setDuplicateCount(duplicates);
    setReading(false);
  }

  function changeSheets(file: InvoiceFile, choice: SheetChoice, name: string, included: boolean) {
    if (file.status === 'failed') return;
    const selectedNames = included
      ? [...choice.selectedNames, name]
      : choice.selectedNames.filter((selected) => selected !== name);
    withConfirmation('Смена листов счёта сбросит результат сверки и ручные правки корректировки.',
      'Изменить листы', () => {
        resetComparison();
        setFiles((current) => current.map((item) => item.id === file.id
          ? { id: file.id, name: file.name, bytes: file.bytes, status: 'selecting', sheets: choice.sheets, selectedNames }
          : item));
      });
  }

  function applySheets(file: Extract<InvoiceFile, { status: 'selecting' }>) {
    const { sheets, selectedNames } = file;
    const data = selectInvoiceSheets(sheets, selectedNames);
    setFiles((current) => current.map((item) => item.id === file.id
      ? { id: file.id, name: file.name, bytes: file.bytes, status: 'ready', data, sheetChoice: { sheets, selectedNames } }
      : item));
  }

  function removeInvoice(file: InvoiceFile) {
    const remove = () => {
      cancelAction();
      setFiles((current) => current.filter((item) => item.id !== file.id));
      if (file.status === 'ready' && !file.data.skippedRows) {
        setLoadedHistory((current) => current?.files.has(file.id)
          ? { ...current, removedFiles: new Set([...current.removedFiles, file.id]) }
          : current);
      }
    };
    if (file.status === 'ready') withConfirmation(
      'Пересчёт после удаления счёта сбросит ручные правки.', 'Удалить счёт', () => {
        resetComparison();
        remove();
      });
    else remove();
  }

  const runVerified: InvoiceAction = async (label, run, failureMessage, verifyBundle) => {
    if (!scope || action) return false;
    const current = ++actionSequence.current;
    const isCurrent = () => actionSequence.current === current && latest.current.scope === scope;
    setAction(label);
    setActionError('');
    try {
      try {
        const snapshot = verifyBundle ? await inspectInvoiceHistoryForExport() : null;
        if (!isCurrent()) return false;
        if (snapshot) {
          if (hasOverlap(snapshot.records)) {
            setRecords(snapshot.records);
            return false;
          }
          if (needsArchivedFiles(snapshot.records.find(({ id }) => id === historyId))) {
            focusArchiveNotice.current = true;
            setRecords(snapshot.records);
            return false;
          }
        }
        await verifySource((latestOrders, latestSkuCodes) => {
          const selected = latestOrders.filter(({ id }) => selectedSet.has(id));
          return selected.length === selectedSet.size && orderFingerprint(sourceId, selected, latestSkuCodes) === scope;
        });
        if (!isCurrent()) return false;
        if (snapshot && !await snapshot.isCurrent())
          throw new Error('Сеанс или история счетов изменились во время проверки. Повторите выгрузку.');
      } catch (failure) {
        if (isCurrent()) {
          if (failure instanceof InvoiceSourceChangedError) setInvalidated(true);
          setActionError(
            failure instanceof Error ? failure.message : 'Не удалось проверить актуальность рабочего сеанса.',
          );
        }
        return false;
      }
      if (!isCurrent()) return false;
      await run(isCurrent);
      return isCurrent();
    } catch {
      if (isCurrent()) setActionError(failureMessage);
      return false;
    } finally {
      if (actionSequence.current === current) setAction('');
    }
  };

  function compare() {
    if (!canCompare || !scope) return;
    withConfirmation(
      'Повторная сверка пересоберёт корректировку и сбросит ручные правки.',
      'Пересобрать сверку',
      () => void runVerified(
        'Сверка…',
        () => {
          const items = readyFiles.flatMap((file) => file.data.items.map((item) => ({
            ...item, sourceFile: file.name, sourceFileId: file.id,
          })));
          const rows = compareInvoice(selectedOrders, items, skuCodes);
          const adjustments = buildInvoiceAdjustments(rows, 'invoice');
          setInputsOpen(false);
          focusResult.current = true;
          setComparison({ scope, fileVersion, rows, adjustments, mode: 'invoice', drafts: new Map() });
          setExportedDraft(null);
          setInvalidated(false);
        },
        'Не удалось сверить заказы со счётом. Повторите сверку.',
      ),
    );
  }

  async function refreshHistory() {
    try {
      setRecords(await loadInvoiceHistory());
      setRecordsError('');
    } catch {
      setRecordsError('Не удалось прочитать историю счетов.');
    }
  }

  function historySessionTitle(record: InvoiceHistoryRecord) {
    if (record.sourceId !== overview?.workspace?.currentDocumentId)
      return overview?.workspace?.sessions?.get(record.sourceId);
  }

  async function openHistoryRecord(record: InvoiceHistoryRecord) {
    if (sessionOpening.current) return false;
    const title = historySessionTitle(record);
    setSessionOpenFailed(false);
    if (title !== undefined) {
      sessionOpening.current = true;
      setOpeningSession(title);
      try {
        await openInvoiceHistorySession(record.sourceId);
        return true;
      } catch {
        setSessionOpenFailed(true);
        return false;
      } finally {
        sessionOpening.current = false;
        setOpeningSession(null);
      }
    }
    if (!sources.some(({ id }) => id === record.sourceId)) {
      setRecordsError('Исходный сеанс недоступен. Счета и итоги входят в JSON-копию истории.');
      return false;
    }
    discardInvoiceDraft('Открытие сохранённой сверки сбросит текущий черновик.', 'Открыть сохранённую сверку', () => {
      resetComparison();
      discardFile();
      setView('compare');
      setBasisSelection({ value: record.basis, historyId: record.id });
      selectSource(record.sourceId);
      setSelectedIds(record.orderIds);
      setResume(record);
    });
    return true;
  }

  function openCloseHistory(rows: ReturnType<typeof compareInvoice>) {
    if (!scope || closed || historyReadOnly || historyBlocked || incomplete || pendingArchivedFiles) return;
    if (overlappingHistory) {
      setActionError(overlapMessage);
      return;
    }
    setActionError('');
    setClosing({
      scope,
      fileVersion,
      comparison: visibleComparison,
      orders: selectedOrders,
      rows,
    });
  }

  async function verifyHistoryClosing(opened: NonNullable<typeof closing>) {
    if (latest.current.activeClosing !== opened) throw new Error(closingError);
    await verifySource(true);
    if (latest.current.activeClosing !== opened) throw new Error(closingError);
  }

  async function saveConfirmations(party: ClosedInvoiceHistory['supplier'], keys: string[]) {
    if (!closing || !closingGroups || closed || historyBusy || !keys.length) return;
    checkHistoryIssuer(party);
    setHistoryBusy(true);
    try {
      await verifyHistoryClosing(closing);
      const selected = new Set(keys);
      const event: ConfirmedInvoiceHistory = {
        kind: 'confirmed', at: new Date().toISOString(), supplier: party,
        documents: readyFiles.map(archiveInvoiceFile),
        positions: closingGroups.flatMap(({ lines }) => lines.filter(({ key }) => selected.has(key))
          .map(({ key, stockStatus }) => ({ key, stockStatus }))),
      };
      const record = makeHistoryRecord(event);
      setRecords(await appendInvoiceHistory(record, activeRecord?.revisions.length ?? 0, historyWorkspace));
      setLoadedHistory(loadedHistoryFiles(record, readyFiles));
      setClosing(null);
      setHistoryNotice('Подтверждённые отказы сохранены. Завершите сверку после получения всех счетов.');
    } catch (failure) {
      void refreshHistory();
      throw failure;
    } finally {
      setHistoryBusy(false);
    }
  }

  function makeHistoryRecord(event: ClosedInvoiceHistory | ConfirmedInvoiceHistory): InvoiceHistoryRecord {
    return {
      id: historyId, sourceId, basis, ...(supplier ? { orderSupplier: supplier } : {}),
      orderIds: [...selectedIds].sort(), revisions: [...(activeRecord?.revisions ?? []), event],
    };
  }

  function checkHistoryIssuer(party: ClosedInvoiceHistory['supplier']) {
    if (issuerError) throw new Error(issuerError);
    const expectedInn = savedParty?.inn ?? detectedInn;
    if (expectedInn && party.inn !== expectedInn) throw new Error(`Укажите ИНН поставщика ${expectedInn}.`);
  }

  async function saveHistory(party: ClosedInvoiceHistory['supplier'], decisions: ReadonlyMap<string, HistoryDecision>) {
    if (!closing || !closingGroups || closed || historyBusy) return;
    checkHistoryIssuer(party);
    setHistoryBusy(true);
    try {
      await verifyHistoryClosing(closing);
      const at = new Date().toISOString();
      const event: ClosedInvoiceHistory = {
        kind: 'closed', at, supplier: party,
        documents: readyFiles.map(archiveInvoiceFile),
        orders: buildHistoryOrders(closing.orders, closingGroups, decisions, at, saved?.orders, confirmations),
      };
      const record = makeHistoryRecord(event);
      setRecords(await appendInvoiceHistory(record, activeRecord?.revisions.length ?? 0, historyWorkspace));
      setLoadedHistory(loadedHistoryFiles(record, readyFiles));
      setClosing(null);
      setHistoryNotice('Итог сверки сохранён в истории.');
    } catch (failure) {
      void refreshHistory();
      throw failure;
    } finally {
      setHistoryBusy(false);
    }
  }

  async function reopenHistory() {
    if (!activeRecord || !closed || reading || historyBusy || historyReadOnly || historyBlocked) return;
    setHistoryBusy(true);
    setActionError('');
    try {
      const at = new Date().toISOString();
      const record: InvoiceHistoryRecord = {
        ...activeRecord, revisions: [...activeRecord.revisions, { kind: 'reopened', at }],
      };
      setRecords(await appendInvoiceHistory(record, activeRecord.revisions.length));
      if (latest.current.historyId !== record.id) return;
      setBasisSelection({ value: record.basis, historyId: record.id });
      if (pendingArchivedFiles && !archivedFilesEdited && !hasEdits) setResume(record);
      setHistoryNotice('Сверка переоткрыта. Проверьте весь комплект и сохраните новый итог.');
    } catch (failure) {
      if (latest.current.historyId === activeRecord.id)
        setActionError(failure instanceof Error ? failure.message : 'Не удалось переоткрыть сверку.');
      void refreshHistory();
    } finally {
      setHistoryBusy(false);
    }
  }

  function reloadArchivedFiles(record: InvoiceHistoryRecord) {
    const reload = () => {
      if (latest.current.historyId !== record.id) return;
      resetComparison();
      setBasisSelection({ value: record.basis, historyId: record.id });
      setResume(record);
    };
    if (archivedFilesEdited) {
      setConfirmation({
        title: 'Заменить изменения в счетах?',
        message: 'Загрузка комплекта заменит несохранённый выбор листов, вернёт удалённые сохранённые счета и сбросит ручные правки корректировки.',
        label: 'Загрузить сохранённые счета',
        run: reload,
      });
    } else withConfirmation('Загрузка сохранённых счетов сбросит ручные правки корректировки.', 'Загрузить сохранённые счета', reload);
  }

  const matchingParties = new Map(records.flatMap((record) => {
    const previous = lastInvoiceHistoryDocuments(record);
    return previous && supplier && record.orderSupplier && supplierKey(record.orderSupplier) === supplierKey(supplier)
      ? [[previous.supplier.inn, previous.supplier] as const] : [];
  }));
  const initialParty = savedParty ?? (matchingParties.size === 1 ? [...matchingParties.values()][0] : undefined);
  const orderColumns: VirtualColumn<EligibleOrder>[] = [
    {
      key: 'selected', header: 'Выбор', width: '59px',
      render: (order) => (
        <input
          type="checkbox"
          aria-label={`Выбрать заказ ${order.supplier} — ${order.branch}`}
          checked={selectedSet.has(order.id)}
          disabled={Boolean(supplier && supplier !== order.supplier)}
          onChange={() => toggleOrder(order)}
        />
      ),
    },
    {
      key: 'supplier', header: 'Поставщик / подразделение', width: 'minmax(210px, 1fr)',
      render: (order) => (
        <div className="invoice-identity">
          <strong>{order.supplier}</strong>
          <small>{order.branch}</small>
          <small>{order.archivedBasis === 'export' ? 'Состав из выгрузки' : order.archivedBasis === 'session' ? 'По данным архивного сеанса' : 'Текущая версия'}</small>
          {order.exportedAt && <small>{new Date(order.exportedAt).toLocaleString('ru-RU')}</small>}
        </div>
      ),
    },
    {
      key: 'status', header: 'Статус', width: '105px',
      render: (order) => (
        <div className="invoice-differences">
          {order.reviewed && <span className="badge NO_NORM">Проверен</span>}
          {order.exported && <span className="badge OK">Выгружен</span>}
        </div>
      ),
    },
    {
      key: 'amount', header: 'Сумма заказа', width: '113px', className: 'num',
      render: (order) => order.totalAmount === null ? '—' : money(order.totalAmount),
    },
  ];

  return (
    <main className="invoices-page">
      <header>
        <h1>Сверка счетов</h1>
        <p>Сверьте заказы одного поставщика со счётом и подготовьте корректировку для 1С.</p>
        <div className="invoice-actions invoice-history-tabs" role="group" aria-label="Раздел счетов">
          <Button className={view === 'compare' ? '' : 'secondary'} aria-pressed={view === 'compare'}
            onClick={() => setView('compare')}>Сверка</Button>
          <Button className={view === 'history' ? '' : 'secondary'} aria-pressed={view === 'history'}
            onClick={() => setView('history')}>История отказов</Button>
        </div>
      </header>
      <div hidden={view !== 'history'}>
        {recordsError && <Alert tone="warning">{recordsError}</Alert>}
        {overviewError && <Alert tone="warning">{overviewError}</Alert>}
        {Boolean(overview?.workspace?.unreadableSessions?.length) && <Alert tone="warning">
          История недоступна для сеансов · {overview?.workspace?.unreadableSessions?.join(', ')}.
          {' '}Показаны данные остальных сеансов.
        </Alert>}
        {overview?.workspace?.sessions === null && <Alert tone="warning">
          Показана история текущей сессии. Чтобы увидеть сводку по пространству, обновите AppBox.
        </Alert>}
        <InvoiceHistoryPanel
          active={active && view === 'history'}
          records={overview?.workspace ? overview.records : records}
          backupRecords={records}
          workspaceName={overview?.workspace?.sessions ? overview.workspace.name : undefined}
          loading={overviewLoading}
          readOnly={historyReadOnly}
          writeBlocked={Boolean(historyBlocked)}
          saveRecovery={saveRecovery}
          openingSession={openingSession !== null}
          openFeedback={openingSession !== null ? <Alert>Открываем сеанс «{openingSession}»…</Alert>
            : sessionOpenFailed ? <Alert tone="danger">Не удалось открыть сессию. Попробуйте ещё раз.</Alert> : null}
          onReload={() => setOverviewReload((value) => value + 1)}
          onRefresh={(next) => { setRecords(next); setOverviewReload((value) => value + 1); }}
          sessionTitle={historySessionTitle}
          onOpen={openHistoryRecord}
        />
      </div>
      <div className="invoice-workflow" hidden={view === 'history'}>
      {historyNotice && <Alert>{historyNotice}</Alert>}

      {visibleComparison && <div className="invoice-actions invoice-source-summary">
        <div>
          <strong>{supplier} · Заказов: {fmtQty(selectedOrders.length)} · Файлов: {fmtQty(readyFiles.length)}</strong>
          <small>{sources.find((source) => source.id === sourceId)?.label} · {[
            ...new Set(selectedOrders.map((order) => order.archivedBasis === 'export'
              ? 'Состав из выгрузки'
              : order.archivedBasis === 'session' ? 'Состав архивного сеанса' : 'Текущий состав')),
          ].join(' / ')}</small>
        </div>
        <Button className="secondary" aria-expanded={inputsOpen} onClick={() => setInputsOpen(!inputsOpen)}>
          {inputsOpen ? 'Свернуть источники' : 'Показать источники'}
        </Button>
        <Button className="secondary" onClick={() => changeSelection([], true)}>Очистить сверку</Button>
      </div>}
      <div className="invoice-inputs" data-collapsed={Boolean(visibleComparison && !inputsOpen)}>
        <section className="panel invoice-source" aria-labelledby="invoice-orders-heading">
          <h2 id="invoice-orders-heading">1. Заказы для сверки</h2>
          <div className="invoice-filters">
            <label className="invoice-session">
              Рабочий сеанс
              <Select value={sourceId} onChange={(event) => changeSource(event.target.value)}>
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>{source.label}</option>
                ))}
              </Select>
            </label>
            {currentSource && <label>
              Версия заказов
              <Select value={basis} onChange={(event) => {
                const next = event.target.value as InvoiceOrderBasis;
                withConfirmation('Смена версии заказа сбросит результат и ручные правки.', 'Сменить версию', () => {
                  resetComparison();
                  setBasisSelection({ value: next, historyId });
                });
              }}>
                <option value="preferred">Последняя выгрузка, если есть</option>
                <option value="current">Текущая проверенная или выгруженная</option>
              </Select>
            </label>}
            <label className="filter-search">
              Поиск заказов
              <SearchInput
                type="search"
                aria-label="Поиск заказов"
                placeholder="Поставщик или подразделение"
                value={orderQuery}
                onValueChange={setOrderQuery}
              />
            </label>
            <label>
              Статус заказов
              <Select value={orderStatus} onChange={(event) => setOrderStatus(event.target.value)}>
                <option value="all">Все</option>
                <option value="reviewed">Проверенные</option>
                <option value="exported">Выгруженные</option>
              </Select>
            </label>
          </div>
          <div className="invoice-selection">
            <small aria-live="polite">
              {supplier ? <><strong>{supplier}</strong> · </> : null}
              Выбрано заказов: {fmtQty(selectedOrders.length)}
              {hiddenSelection > 0 && ` · Скрыто фильтром: ${fmtQty(hiddenSelection)}`}
            </small>
            {supplier && <Button className="secondary" onClick={() => changeSelection(
              orders.filter((order) => order.supplier === supplier).map(({ id }) => id),
            )}>Все заказы поставщика</Button>}
            <Button
              className="secondary"
              disabled={selectedIds.length === 0}
              onClick={() => changeSelection([])}
            >
              Снять выбор
            </Button>
          </div>
          {error ? (
            <Alert tone={orders.length ? 'warning' : 'danger'}>{error}</Alert>
          ) : null}
          {historyError && <Alert tone="warning">{historyError}</Alert>}
          {transferSaving && (
            <Alert tone="warning">
              Текущие заказы станут доступны после сохранения перемещений и пересчёта.
              {' '}Выгруженные версии доступны для сверки.
              {comparison && waitingForComparisonOrders && ' Черновик сохранён в этом окне.'}
            </Alert>
          )}
          {pendingRecalculation && !transferSaving && (
            <Alert tone="warning">
              Изменения перемещений ещё не учтены в заказах.{' '}
              {historyReadOnly ? 'Сотрудник с правом редактирования сможет пересчитать текущие заказы.'
                : currentSource ? 'Для сверки текущих заказов пересчитайте их в разделе «Заказы».'
                : 'Для сверки текущих заказов откройте этот сеанс и пересчитайте заказы.'}{' '}
              Выгруженные версии доступны для сверки.
              {comparison && waitingForComparisonOrders && ' Черновик сохранён в этом окне.'}
            </Alert>
          )}
          {loading ? (
            <Alert>Загрузка заказов…</Alert>
          ) : orders.length > 0 ? (
            <VirtualTable
              rows={visibleOrders}
              columns={orderColumns}
              getRowKey={(order) => order.id}
              maxHeight="min(32vh, 300px)"
              emptyMessage="По заданным фильтрам нет заказов."
            />
          ) : !error && !pendingRecalculation ? (
            <EmptyState>В сеансе нет проверенных или выгруженных заказов с позициями для сверки.</EmptyState>
          ) : null}
          {selectionUnavailable && !pendingRecalculation && (
            <Alert tone="warning">Часть выбранных заказов недоступна. Снимите выбор и отметьте нужные заказы одного поставщика.</Alert>
          )}
        </section>

        <section className="panel invoice-upload" aria-labelledby="invoice-file-heading">
          <h2 id="invoice-file-heading">2. Счета поставщика</h2>
          <input
            ref={fileInput}
            hidden
            multiple
            type="file"
            aria-label="Файл счёта поставщика"
            accept=".xlsx,.xls"
            onChange={(event) => {
              const next = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              const replaceId = replacement.current;
              replacement.current = null;
              if (completeSelection) void addInvoices(next, replaceId);
            }}
          />
          <div className="invoice-actions">
            <Button className="secondary" disabled={!completeSelection || reading || historyBusy || Boolean(action)}
              onClick={() => {
                replacement.current = null;
                fileInput.current?.click();
              }}>
              <BrandIcon name="upload" /> Добавить счета
            </Button>
            <Button disabled={!completeSelection || !canCompare || Boolean(action)}
              aria-busy={action === 'Сверка…'} onClick={compare}>
              <BrandIcon name="swap" /> {action === 'Сверка…' ? action : 'Сравнить'}
            </Button>
          </div>
          {!historyReadOnly && completeSelection && !files.length && !reading && !closed && !pendingArchivedFiles &&
            (!hasArchivedFiles || archiveCleared) && <Button className="secondary"
            disabled={Boolean(action) || historyBusy || Boolean(historyBlocked) || overlappingHistory}
            onClick={() => openCloseHistory(compareInvoice(selectedOrders, [], skuCodes))}>Зафиксировать отказ без счёта</Button>}
          {reading && <Alert>Читаем счета…</Alert>}
          {issuerError && <Alert tone="danger">{issuerError}</Alert>}
          {duplicateCount > 0 && <Alert>Пропущено повторных файлов: {fmtQty(duplicateCount)}.</Alert>}
          {!files.length && !reading && (
            <p className="invoice-upload-hint">{completeSelection ? 'Выберите один или несколько файлов .xlsx или .xls.' : 'Сначала отметьте заказы одного поставщика.'}</p>
          )}
          {files.map((file) => {
            const choice = file.status === 'selecting' ? file : file.status === 'ready' ? file.sheetChoice : undefined;
            return (
              <div className="invoice-file-entry" key={file.id}>
                <div className="invoice-file-info">
                  <BrandIcon name="file" />
                  <span>
                    <strong>{file.name}</strong>
                    <small>{file.status === 'ready'
                      ? `${fmtQty(file.data.items.length)} поз. · ${invoiceFileAmount(file.data.items)}`
                      : file.status === 'selecting' ? 'Выберите листы' : 'Файл не прочитан'}</small>
                    {file.status === 'ready' && <small>
                      {file.data.issuerInns?.length
                        ? `ИНН поставщика: ${file.data.issuerInns.join(', ')}`
                        : 'ИНН поставщика нужно сверить вручную'}
                    </small>}
                  </span>
                  <Button className="secondary" disabled={reading || Boolean(action)} onClick={() => removeInvoice(file)}
                    aria-label={`Удалить счёт ${file.name}`}>Удалить</Button>
                </div>
                {file.status === 'failed' && <Alert tone="danger">
                  {file.error}{' '}
                  <Button className="secondary" disabled={reading || historyBusy || Boolean(action) || !completeSelection}
                    onClick={() => {
                      replacement.current = file.id;
                      fileInput.current?.click();
                    }}>Заменить {file.name}</Button>
                </Alert>}
                {choice && <InvoiceSheets {...choice} applied={file.status === 'ready'} disabled={reading || Boolean(action)}
                  onChange={(name, included) => changeSheets(file, choice, name, included)}
                  onApply={() => { if (file.status === 'selecting') applySheets(file); }} />}
                {file.status === 'ready' && file.data.warnings.length > 0 && (
                  <details className="invoice-file-warnings">
                    <summary>Замечания к счёту ({file.data.warnings.length})</summary>
                    <ul>{file.data.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
                  </details>
                )}
              </div>
            );
          })}
          {incomplete && !reading && <Alert tone="warning">
            Неполный комплект. Файлов с ошибкой: {fmtQty(failedFiles)}. Без выбранных листов: {fmtQty(pendingFiles)}.
            Пропущено товарных строк: {fmtQty(skippedRows)}. Для выгрузки в 1С примените выбор листов, исправьте или удалите проблемные файлы.
          </Alert>}
        </section>
      </div>

      {comparison && !visibleComparison && !waitingForComparisonOrders && (
        <Alert tone="warning">
          {comparison.scope !== scope || invalidated ? 'Заказы изменились или сеанс недоступен.' : 'Состав счетов изменился.'}
          {' '}Повторите сверку, чтобы открыть актуальный результат и экспорт.
        </Alert>
      )}
      {closed && <Alert>
        Итог выбранных заказов уже в истории.{' '}
        {!historyReadOnly && <Button className="secondary" disabled={reading || historyBusy || Boolean(action) || Boolean(historyBlocked)}
          onClick={() => void reopenHistory()}>Переоткрыть сверку</Button>}
      </Alert>}
      {pendingArchivedFiles && activeRecord && <div ref={archiveNotice} tabIndex={-1}><Alert>
        {loadedHistory?.id === historyId
          ? 'В истории обновился комплект счетов. Загрузите его перед продолжением.'
          : 'В истории есть счета по выбранным заказам.'}{' '}
        <Button className="secondary" disabled={reading || Boolean(action) || historyBusy}
          onClick={() => reloadArchivedFiles(activeRecord)}>Загрузить сохранённые счета</Button>
      </Alert></div>}
      {actionError && <Alert tone="danger">{actionError}</Alert>}
      {overlappingHistory && !visibleComparison && <Alert tone="warning">{overlapMessage}</Alert>}
      {visibleComparison && (
        <InvoiceResults
          key={visibleComparison.scope}
          comparison={visibleComparison}
          headingRef={resultHeading}
          documentTotals={readyFiles.map((file) => ({
            id: file.id, name: file.name, payable: file.data.payable,
            lineTotal: invoiceLineTotal(file.data.items),
          }))}
          supplier={supplier!}
          fileName={readyFiles.length === 1 ? readyFiles[0]!.name : `Счетов: ${fmtQty(readyFiles.length)}`}
          incomplete={incomplete || pendingArchivedFiles}
          correctionBlocked={overlappingHistory ? overlapMessage : undefined}
          action={action}
          runVerified={runVerified}
          onChange={(changes) => {
            cancelAction();
            setComparison({ ...visibleComparison, ...changes });
          }}
          onExported={() => setExportedDraft(visibleComparison)}
          confirmReplace={withConfirmation}
          currentDeficits={currentDeficits}
          historyAction={!closed && !historyReadOnly && <Button disabled={incomplete || pendingArchivedFiles || overlappingHistory || historyBusy || Boolean(action || historyBlocked)}
            onClick={() => openCloseHistory(visibleComparison.rows)}>Завершить сверку</Button>}
        />
      )}
      </div>
      {closing && closingGroups && <CloseInvoiceHistoryDialog groups={closingGroups} previous={saved?.orders ?? []}
        initialName={(!detectedInn || detectedInn === initialParty?.inn ? initialParty?.name : undefined)
          ?? supplier ?? ''}
        initialInn={savedParty?.inn ?? detectedInn ?? initialParty?.inn ?? ''}
        innReadOnly={Boolean(savedParty || detectedInn)}
        unverifiedFileNames={unverifiedFiles.map(({ name }) => name)}
        confirmations={confirmations} noDocuments={!readyFiles.length} busy={historyBusy}
        saveRecovery={saveRecovery}
        unavailable={activeClosing ? undefined : closingError}
        onClose={() => setClosing(null)} onSave={saveHistory} onConfirm={saveConfirmations} />}
      {confirmation && (
        <Dialog
          title={confirmation.title ?? 'Сбросить ручные правки?'}
          onClose={() => setConfirmation(null)}
          actions={
            <>
              <Button className="secondary" onClick={() => setConfirmation(null)}>Отмена</Button>
              <Button onClick={() => {
                const { run } = confirmation;
                setConfirmation(null);
                run();
              }}>{confirmation.label}</Button>
            </>
          }
        >
          <p>{confirmation.message}</p>
        </Dialog>
      )}
    </main>
  );
}

function orderFingerprint(sourceId: string, orders: readonly EligibleOrder[], skuCodes: readonly string[]): string {
  return JSON.stringify([
    sourceId,
    skuCodes,
    orders.map((order) => [
      order.id,
      order.supplier,
      order.branch,
      order.reviewed,
      order.exported,
      order.archivedBasis,
      order.lines.filter((line) => line.orderQty > 0).map((line) => [
        line.skuCode, line.article, line.name, line.orderQty, line.unit, line.unitPrice, line.amount,
      ]),
    ]),
  ]);
}

function invoiceLineTotal(items: InvoiceItem[]): number | null {
  const amounts = items.map((item) => item.amount ?? (item.price === null ? null : moneyProduct(item.quantity, item.price)));
  return amounts.some((amount) => amount === null) ? null : moneySum(amounts as number[]);
}

function invoiceFileAmount(items: InvoiceItem[]): string {
  const total = invoiceLineTotal(items);
  return total === null ? 'Сумма неизвестна' : money(total);
}
