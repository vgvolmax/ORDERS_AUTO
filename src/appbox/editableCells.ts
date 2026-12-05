import type { WorkspaceData } from '../domain/workspace';
import { beginAddressedEdit, isAddressedRecord, type WorkingDocumentStore, type WorkingRecord } from './documentValue';

export type QuantityAddress =
  | { kind: 'order'; branch: string; skuCode: string }
  | { kind: 'transfer'; runId: string; sourceLineId: string };

type QuantityValue = { qty: number | null; orderId: string } | { qty: number; originalQty?: number };

type QuantityCell = { address: QuantityAddress; phase: string | null; value: QuantityValue | null };

export interface QuantityEdit {
  value: number;
  save(qty: number): Promise<number>;
  cancel(): Promise<unknown>;
}

export const legacyCellPhase = 'initial';
export const quantityKey = (address: QuantityAddress) => JSON.stringify(address.kind === 'order'
  ? [address.kind, address.branch, address.skuCode]
  : [address.kind, address.runId, address.sourceLineId]);

export function readQuantityCell(row: WorkingRecord): QuantityCell {
  const cell = JSON.parse(row.values.payload) as QuantityCell;
  const address = cell?.address;
  const validAddress = address?.kind === 'order'
    ? typeof address.branch === 'string' && typeof address.skuCode === 'string'
    : address?.kind === 'transfer' && typeof address.runId === 'string' && typeof address.sourceLineId === 'string';
  const value = cell?.value;
  const validValue = cell?.phase === null ? value === null : typeof cell?.phase === 'string' && value &&
    (address?.kind === 'order'
      ? 'orderId' in value && typeof value.orderId === 'string' && (value.qty === null || (Number.isFinite(value.qty) && value.qty >= 0))
      : !('orderId' in value) && Number.isSafeInteger(value.qty) && value.qty > 0 &&
        (value.originalQty === undefined || (Number.isSafeInteger(value.originalQty) && value.originalQty > 0)));
  if (!validAddress || !validValue) throw new Error('Не удалось прочитать сохранённое количество в AppBox.');
  return cell;
}

export function beginQuantityEdit(api: WorkingDocumentStore, address: QuantityAddress, onLost: (error: Error) => void) {
  const key = quantityKey(address);
  return beginAddressedEdit(api, 'work', key, JSON.stringify({ address, phase: null, value: null } satisfies QuantityCell),
    row => quantityKey(readQuantityCell(row).address) === key, onLost);
}

export function applyQuantityCells(data: WorkspaceData, rows: readonly WorkingRecord[], phase: string) {
  const activeOrders = new Map<string, { address: Extract<QuantityAddress, { kind: 'order' }>; value: Extract<QuantityValue, { orderId: string }> }>();
  const activeTransfers = new Map<string, Extract<QuantityValue, { qty: number }>>();
  const keys = new Map<string, string>();
  let revision = 0;
  for (const row of rows) {
    if (!isAddressedRecord(row.id)) continue;
    const cell = readQuantityCell(row);
    const key = quantityKey(cell.address);
    keys.set(row.id, key);
    if (cell.value) revision = Math.max(revision, row.fieldRevisions.payload ?? row.revision);
    if (cell.phase !== phase || !cell.value) continue;
    if (cell.address.kind === 'order' && 'orderId' in cell.value) activeOrders.set(key, { address: cell.address, value: cell.value });
    else if (cell.address.kind === 'transfer' && !('orderId' in cell.value) &&
      cell.address.runId === data.rebalance.proposal?.runId) {
      activeTransfers.set(cell.address.sourceLineId, cell.value);
    }
  }
  let result = data;
  if (activeOrders.size) {
    const edits = data.edits.filter(({ branch, skuCode }) => !activeOrders.has(quantityKey({ kind: 'order', branch, skuCode })));
    const changed = new Set<string>();
    for (const { address: { branch, skuCode }, value: { qty, orderId } } of activeOrders.values()) {
      if (qty !== null) edits.push({ branch, skuCode, qty });
      changed.add(orderId);
    }
    result = { ...result, edits,
      reviewedOrderIds: result.reviewedOrderIds.filter(id => !changed.has(id)),
      exportedOrderIds: result.exportedOrderIds.filter(id => !changed.has(id)) };
  }
  if (activeTransfers.size && data.rebalance.proposal) {
    const proposal = data.rebalance.proposal;
    const transfers = proposal.transfers.map(line => {
      const saved = activeTransfers.get(line.sourceLineId);
      if (!saved) return line;
      const { originalQty: _prior, ...base } = line;
      return { ...base, ...saved };
    });
    result = { ...result, rebalance: { ...result.rebalance, proposal: { ...proposal, transfers } } };
  }
  return { data: result, keys, revision };
}

export function quantityPayload(address: QuantityAddress, phase: string, value: QuantityValue) {
  return JSON.stringify({ address, phase, value } satisfies QuantityCell);
}

// A published snapshot contains the folded values. Keep the latest confirmed
// cell revision until another save advances it, so open clients can compare it.
export function foldedQuantityRecords(rows: readonly WorkingRecord[]) {
  const cells = rows.filter(row => isAddressedRecord(row.id));
  let latest: WorkingRecord | undefined;
  for (const cell of cells) {
    if (readQuantityCell(cell).value && (!latest || cell.revision > latest.revision)) latest = cell;
  }
  return cells.filter(cell => cell !== latest);
}
