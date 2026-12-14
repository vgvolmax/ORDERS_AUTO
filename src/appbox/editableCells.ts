import { getTransferAmountFilter } from '../domain/rebalancing';
import { applyTransferCondition, isTransferConditionChange, type TransferConditionChange } from '../domain/rebalancing/transferConditions';
import type { WorkspaceData } from '../domain/workspace';
import { canonicalLegacyBranch, legacyMinMaxBranchNames } from '../domain/legacyMinMaxBranches';
import { beginAddressedEdit, isAddressedRecord, type WorkingDocumentStore, type WorkingRecord } from './documentValue';

export type QuantityAddress =
  | { kind: 'order'; branch: string; skuCode: string; orderId?: string }
  | { kind: 'transfer'; runId: string; sourceLineId: string }
  | { kind: 'order-minimum' }
  | { kind: 'transfer-minimum' }
  | { kind: 'transfer-condition'; field: 'receiverPct' };

type TransferConditionAddress = { kind: 'transfer-condition'; field: TransferConditionChange['field'] };
type CellAddress = QuantityAddress | TransferConditionAddress | { kind: 'transfer-stock'; skuCode: string; fromBranchId: string };
type OrderValue = { qty: number | null; orderId: string; reviewMask?: string | undefined };
type TransferValue = { qty: number; originalQty?: number };
type TransferStock = { lines: Record<string, TransferValue> };
type MinimumValue = { qty: number; reviewMask?: string | undefined };
type QuantityValue = OrderValue | TransferValue | MinimumValue | { condition: TransferConditionChange };
type QuantityCell = { address: CellAddress; phase: string | null; value: QuantityValue | TransferStock | null };
export type TransferStockAddress = Extract<CellAddress, { kind: 'transfer-stock' }>;

export interface QuantityEdit {
  value: number;
  save(qty: number): Promise<number>;
  cancel(): Promise<unknown>;
}

export const legacyCellPhase = 'initial';
export function quantityKey(address: CellAddress): string {
  switch (address.kind) {
    case 'order': return JSON.stringify([address.kind, address.branch, address.skuCode]);
    case 'transfer': return JSON.stringify([address.kind, address.runId, address.sourceLineId]);
    case 'transfer-stock': return JSON.stringify([address.kind, address.skuCode, address.fromBranchId]);
    case 'transfer-condition': return JSON.stringify([address.kind, address.field]);
    default: return address.kind;
  }
}

export function readQuantityCell(row: WorkingRecord): QuantityCell {
  const cell = JSON.parse(row.values.payload) as QuantityCell;
  const address = cell?.address;
  const value = cell?.value;
  const validNonNegative = (qty: number | null) => qty !== null && Number.isFinite(qty) && qty >= 0;
  const validMask = (data: object) => !('reviewMask' in data) || typeof data.reviewMask === 'string';
  const marker = cell?.phase === null && value === null;
  const saved = typeof cell?.phase === 'string' && value && typeof value === 'object';
  const validTransfer = (data: unknown): data is TransferValue => Boolean(data && typeof data === 'object' && 'qty' in data &&
    typeof data.qty === 'number' && Number.isSafeInteger(data.qty) && data.qty > 0 &&
    (!('originalQty' in data) || data.originalQty === undefined ||
      (typeof data.originalQty === 'number' && Number.isSafeInteger(data.originalQty) && data.originalQty > 0)));
  let valid = false;
  switch (address?.kind) {
    case 'order':
      valid = typeof address.branch === 'string' && typeof address.skuCode === 'string' && Boolean(marker ||
        saved && 'orderId' in value && typeof value.orderId === 'string' && (value.qty === null || validNonNegative(value.qty)) && validMask(value));
      break;
    case 'transfer':
      valid = typeof address.runId === 'string' && typeof address.sourceLineId === 'string' && Boolean(marker ||
        saved && !('orderId' in value) && validTransfer(value));
      break;
    case 'order-minimum':
    case 'transfer-minimum':
      valid = Boolean(marker || saved && 'qty' in value && validNonNegative(value.qty) && validMask(value));
      break;
    case 'transfer-stock':
      valid = typeof address.skuCode === 'string' && typeof address.fromBranchId === 'string' && Boolean(marker ||
        saved && 'lines' in value && value.lines && typeof value.lines === 'object' &&
        !Array.isArray(value.lines) && Object.values(value.lines).every(validTransfer));
      break;
    case 'transfer-condition':
      valid = typeof address.field === 'string' && Boolean(marker || saved && 'condition' in value &&
        value.condition?.field === address.field && isTransferConditionChange(value.condition));
      break;
  }
  if (!valid) throw new Error('Не удалось прочитать сохранённое количество в AppBox.');
  return cell;
}

export function beginQuantityEdit(
  api: WorkingDocumentStore,
  address: CellAddress,
  onLost: (error: Error) => void,
  knownRecords?: readonly WorkingRecord[],
) {
  const key = quantityKey(address);
  const space = address.kind === 'transfer-condition' ? 'conditions'
    : address.kind === 'order' || address.kind === 'transfer' ? 'cells' : 'workspace';
  return beginAddressedEdit(api, 'work', key, JSON.stringify({ address, phase: null, value: null } satisfies QuantityCell),
    row => quantityKey(readQuantityCell(row).address) === key, onLost, space, knownRecords);
}

function snapshotReviewIds(data: WorkspaceData) {
  return [...new Set([...data.reviewedOrderIds, ...data.exportedOrderIds])];
}

// The saved snapshot is the basis for the mask until publication folds all
// cells into a new snapshot. One bit per approval keeps a threshold row small.
export function encodeReviewMask(base: WorkspaceData, current: WorkspaceData, changed: ReadonlySet<string>) {
  const currentIds = new Set(snapshotReviewIds(current));
  const ids = snapshotReviewIds(base);
  const bits = new Uint8Array(Math.ceil(ids.length / 8));
  let length = 0;
  ids.forEach((id, index) => {
    if (currentIds.has(id) && !changed.has(id)) return;
    const offset = index >> 3;
    bits[offset] = bits[offset]! | (1 << (index & 7));
    length = offset + 1;
  });
  return length ? btoa(Array.from(bits.subarray(0, length), byte => String.fromCharCode(byte)).join('')) : undefined;
}

export function applyQuantityCells(data: WorkspaceData, rows: readonly WorkingRecord[], phase: string) {
  const activeOrders = new Map<string, {
    address: Extract<QuantityAddress, { kind: 'order' }>; value: OrderValue; revision: number; canonical: boolean;
  }>();
  const activeTransfers = new Map<string, TransferValue>();
  const stockTransfers = new Map<string, TransferValue>();
  const conditions: TransferConditionChange[] = [];
  const keys = new Map<string, string>();
  let orderMinimum: MinimumValue | undefined;
  let transferMinimum: number | undefined;
  const reviewIds = snapshotReviewIds(data);
  const invalidated = new Set<string>();
  let revision = 0;
  let branchNames: ReadonlyMap<string, string> | undefined;
  const orderAddress = (branch: string, skuCode: string) => ({
    kind: 'order' as const, skuCode,
    branch: canonicalLegacyBranch(branch, branchNames ??= legacyMinMaxBranchNames(data.minMax, data.minMaxIssues)),
  });
  for (const row of rows) {
    if (!isAddressedRecord(row.id)) continue;
    const { address: sourceAddress, phase: savedPhase, value } = readQuantityCell(row);
    const address = sourceAddress.kind === 'order' ? orderAddress(sourceAddress.branch, sourceAddress.skuCode) : sourceAddress;
    const key = quantityKey(address);
    if (address.kind !== 'transfer-stock') keys.set(row.id, key);
    if (!value) continue;
    const cellRevision = row.fieldRevisions.payload ?? row.revision;
    revision = Math.max(revision, cellRevision);
    if (savedPhase !== phase) continue;
    if ('reviewMask' in value && value.reviewMask) {
      const bits = atob(value.reviewMask);
      reviewIds.forEach((id, index) => {
        if (bits.charCodeAt(index >> 3) & (1 << (index & 7))) invalidated.add(id);
      });
    }
    if ('condition' in value) {
      conditions.push(value.condition);
    } else if ('lines' in value) {
      for (const [id, transfer] of Object.entries(value.lines)) stockTransfers.set(id, transfer);
    } else if (address.kind === 'order' && 'orderId' in value) {
      const current = activeOrders.get(key);
      const canonical = sourceAddress.kind === 'order' && sourceAddress.branch === address.branch;
      // Copies can reseed revisions in a different order. A canonical decision
      // supersedes any legacy alias, including an explicit reset to the calculated quantity.
      if (!current || (canonical !== current.canonical ? canonical : cellRevision > current.revision))
        activeOrders.set(key, { address, value, revision: cellRevision, canonical });
    } else if (address.kind === 'transfer' && !('orderId' in value) && address.runId === data.rebalance.proposal?.runId) {
      activeTransfers.set(address.sourceLineId, value);
    } else if (address.kind === 'order-minimum' && value.qty !== null) orderMinimum = value as MinimumValue;
    else if (address.kind === 'transfer-minimum' && value.qty !== null) transferMinimum = value.qty;
  }
  let result = data;
  if (activeOrders.size || orderMinimum) {
    const edits = data.edits.filter(({ branch, skuCode }) => !activeOrders.has(quantityKey(orderAddress(branch, skuCode))));
    for (const { address: { branch, skuCode }, value: { qty, orderId } } of activeOrders.values()) {
      if (qty !== null) edits.push({ branch, skuCode, qty });
      invalidated.add(orderId);
    }
    result = { ...result, edits,
      ...(orderMinimum && { settings: { ...result.settings, minimumOrderAmount: orderMinimum.qty } }),
      reviewedOrderIds: result.reviewedOrderIds.filter(id => !invalidated.has(id)),
      exportedOrderIds: result.exportedOrderIds.filter(id => !invalidated.has(id)) };
  }
  if ((activeTransfers.size || stockTransfers.size) && result.rebalance.proposal) {
    const proposal = result.rebalance.proposal;
    const transfers = proposal.transfers.map(line => {
      const saved = stockTransfers.get(line.sourceLineId) ?? activeTransfers.get(line.sourceLineId);
      if (!saved) return line;
      const { originalQty: _prior, ...base } = line;
      return { ...base, ...saved };
    });
    result = { ...result, rebalance: { ...result.rebalance, proposal: { ...proposal, transfers } } };
  }
  if (transferMinimum !== undefined || conditions.length) {
    let config = conditions.reduce(applyTransferCondition, result.rebalance.config);
    if (transferMinimum !== undefined) {
      const transferAmountFilter = { ...getTransferAmountFilter(config), threshold: transferMinimum };
      config = { ...config, transferAmountFilter };
    }
    result = { ...result, rebalance: { ...result.rebalance, config } };
  }
  return { data: result, keys, revision, ordersChanged: Boolean(activeOrders.size || orderMinimum) };
}

export function quantityPayload(address: QuantityAddress, phase: string, value: QuantityValue) {
  return JSON.stringify({ address, phase, value } satisfies QuantityCell);
}

export function transferConditionPayload(address: TransferConditionAddress, phase: string, condition: TransferConditionChange) {
  return JSON.stringify({ address, phase, value: { condition } } satisfies QuantityCell);
}

export function stockPayload(record: WorkingRecord, phase: string, sourceLineId: string, value: TransferValue) {
  const stock = readQuantityCell(record);
  const priorLines = stock.phase === phase && stock.value && 'lines' in stock.value ? stock.value.lines : {};
  return JSON.stringify({ address: stock.address, phase, value: { lines: { ...priorLines, [sourceLineId]: value } } } satisfies QuantityCell);
}

// A published snapshot contains the folded values. Keep the latest confirmed
// revision and a small set of reusable records; the new cell phase makes their
// old values inert. Bound both the document space and the number of records.
const reusableCellLimit = 128;
const reusableCellBytes = 64 * 1024;

export function foldedQuantityRecords(rows: readonly WorkingRecord[]) {
  const cells = rows.filter(row => isAddressedRecord(row.id))
    .sort((a, b) => b.revision - a.revision);
  const latest = cells.find(cell => readQuantityCell(cell).value);
  let kept = 0;
  let bytes = 0;
  const encoder = new TextEncoder();
  return cells.filter(cell => {
    if (cell === latest) return false;
    const size = encoder.encode(JSON.stringify(cell.values.payload)).byteLength + 128;
    if (kept === reusableCellLimit || bytes + size > reusableCellBytes) return true;
    kept++;
    bytes += size;
    return false;
  });
}
