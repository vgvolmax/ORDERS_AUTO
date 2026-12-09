import { moneyProduct, moneyProductsLessThan } from '../money';
import { acceptedTotals, routeAllows } from './constraints';
import { isStepQuantity, quantityFromUnits, receiverTarget, stepUnits, sumQuantities } from './numbers';
import { getTransferAmountFilter, stockExceedsAmountException } from './transferAmounts';
import {
  RebalanceError,
  stockKey,
  type AcceptedTransfer,
  type RebalanceConfig,
  type RebalanceProposal,
  type RebalanceSnapshot,
  type RebalanceTransfer,
} from './types';

export interface TransferQuantityInput {
  snapshot: RebalanceSnapshot;
  proposal: RebalanceProposal;
  accepted: readonly AcceptedTransfer[];
  rejectedLineIds: readonly string[];
  config: RebalanceConfig;
}

export interface TransferQuantityDetails {
  maxQty: number;
  reservedOtherQty: number;
  originalQty: number;
  donorAfter: number;
  recipientAfter: number;
  donorMax: number;
  recipientMax: number;
  recipientTarget: number;
  amount: number | null;
  amountThreshold: number | null;
  belowAmountThreshold: boolean;
}

function activePlan(input: TransferQuantityInput) {
  const resolved = new Set(input.rejectedLineIds);
  for (const line of input.accepted) {
    if (line.sourceRunId === input.proposal.runId) resolved.add(line.sourceLineId);
  }
  return [...input.accepted, ...input.proposal.transfers.filter(line => !resolved.has(line.sourceLineId))];
}

function groupedBySku<T extends { skuCode: string }>(rows: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.skuCode);
    if (group) group.push(row);
    else groups.set(row.skuCode, [row]);
  }
  return groups;
}

const snapshotIndexes = new WeakMap<RebalanceSnapshot, {
  skus: Map<string, RebalanceSnapshot['skus'][number]>;
  stocks: Map<string, RebalanceSnapshot['stocks'][number]>;
}>();

function indexSnapshot(snapshot: RebalanceSnapshot) {
  let index = snapshotIndexes.get(snapshot);
  if (!index) {
    index = {
      skus: new Map(snapshot.skus.map(sku => [sku.skuCode, sku])),
      stocks: new Map(snapshot.stocks.map(row => [stockKey(row.skuCode, row.branchId), row])),
    };
    snapshotIndexes.set(snapshot, index);
  }
  return index;
}

const proposalIndexes = new WeakMap<RebalanceProposal, {
  lines: Map<string, RebalanceTransfer>;
  bySku: Map<string, RebalanceTransfer[]>;
}>();
const acceptedIndexes = new WeakMap<readonly AcceptedTransfer[], Map<string, AcceptedTransfer[]>>();
const rejectedIndexes = new WeakMap<readonly string[], Set<string>>();

export function describeTransferQuantity(
  input: TransferQuantityInput,
  sourceLineId: string,
  draftQty?: number,
): TransferQuantityDetails | null {
  const { snapshot, proposal, accepted, config } = input;
  let planIndex = proposalIndexes.get(proposal);
  if (!planIndex) {
    planIndex = {
      lines: new Map(proposal.transfers.map(line => [line.sourceLineId, line])),
      bySku: groupedBySku(proposal.transfers),
    };
    proposalIndexes.set(proposal, planIndex);
  }
  const line = planIndex.lines.get(sourceLineId);
  if (!line || !routeAllows(config, line.fromBranchId, line.toBranchId)) return null;

  let acceptedBySku = acceptedIndexes.get(accepted);
  if (!acceptedBySku) {
    acceptedBySku = groupedBySku(accepted);
    acceptedIndexes.set(accepted, acceptedBySku);
  }
  const acceptedSku = acceptedBySku.get(line.skuCode) ?? [];
  const resolved = new Set(acceptedSku.filter(t => t.sourceRunId === proposal.runId).map(t => t.sourceLineId));
  if (resolved.has(sourceLineId)) return null;

  const { skus, stocks } = indexSnapshot(snapshot);
  const sku = skus.get(line.skuCode);
  const donorKey = stockKey(line.skuCode, line.fromBranchId);
  const recipientKey = stockKey(line.skuCode, line.toBranchId);
  const donor = stocks.get(donorKey);
  const recipient = stocks.get(recipientKey);
  if (!sku?.quantityStep || !donor || donor.max == null || !recipient ||
      recipient.min == null || recipient.max == null) return null;

  let rejected = rejectedIndexes.get(input.rejectedLineIds);
  if (!rejected) {
    rejected = new Set(input.rejectedLineIds);
    rejectedIndexes.set(input.rejectedLineIds, rejected);
  }
  const otherLines = (planIndex.bySku.get(line.skuCode) ?? []).filter(t =>
    t.sourceLineId !== sourceLineId && !resolved.has(t.sourceLineId) && !rejected.has(t.sourceLineId),
  );
  const totals = acceptedTotals([...acceptedSku, ...otherLines]);
  const reservedOtherQty = totals.outgoing.get(donorKey) ?? 0;
  const free = Math.max(0, sumQuantities([donor.stock, -reservedOtherQty]));
  const qty = draftQty !== undefined && Number.isFinite(draftQty) && draftQty > 0
    ? draftQty : line.qty;
  const filter = getTransferAmountFilter(config);
  const price = sku.referencePrice;
  const amount = price == null ? null : moneyProduct(qty, price);
  const exception = config.stockAmountException;
  const amountExempt = filter.enabled && exception?.enabled && stockExceedsAmountException(
    donor,
    sumQuantities(acceptedSku.filter(t => t.sourceRunId !== proposal.runId &&
      t.fromBranchId === line.fromBranchId).map(t => t.qty)),
    exception.multiplier,
  );
  return {
    maxQty: quantityFromUnits(stepUnits(free, sku.quantityStep), sku.quantityStep),
    reservedOtherQty,
    originalQty: line.originalQty ?? line.qty,
    donorAfter: sumQuantities([donor.stock, totals.incoming.get(donorKey) ?? 0, -reservedOtherQty, -qty]),
    recipientAfter: sumQuantities([recipient.stock, totals.incoming.get(recipientKey) ?? 0, -(totals.outgoing.get(recipientKey) ?? 0), qty]),
    donorMax: donor.max,
    recipientMax: recipient.max,
    recipientTarget: receiverTarget(recipient.min, recipient.max, config.receiverPct),
    amount: amount != null && Number.isFinite(amount) ? amount : null,
    amountThreshold: filter.enabled && !amountExempt ? filter.threshold : null,
    belowAmountThreshold: Boolean(filter.enabled && !amountExempt && (
      price == null || moneyProductsLessThan([[qty, price]], filter.threshold)
    )),
  };
}

/** Checks the active proposal and ledger together, once per accepted batch. */
export function assertTransferReservations(
  input: TransferQuantityInput,
  additions: readonly RebalanceTransfer[],
): void {
  const totals = acceptedTotals(activePlan(input));
  const stocks = new Map(input.snapshot.stocks.map((row) => [stockKey(row.skuCode, row.branchId), row.stock]));
  for (const line of additions) {
    const key = stockKey(line.skuCode, line.fromBranchId);
    if ((totals.outgoing.get(key) ?? 0) > (stocks.get(key) ?? 0))
      throw new RebalanceError('TRANSFER_STOCK_RESERVED');
  }
}

export function assertEditableTransferQuantity(
  input: TransferQuantityInput,
  sourceLineId: string,
  qty: number,
): void {
  const line = input.proposal.transfers.find((t) => t.sourceLineId === sourceLineId);
  if (!line) throw new RebalanceError('STALE_PROPOSAL');
  if (!routeAllows(input.config, line.fromBranchId, line.toBranchId))
    throw new RebalanceError('TRANSFER_ROUTE_UNAVAILABLE');
  const step = input.snapshot.skus.find((s) => s.skuCode === line.skuCode)?.quantityStep;
  if (!step || !isStepQuantity(qty, step)) throw new RebalanceError('INVALID_TRANSFER_QUANTITY');
  const details = describeTransferQuantity(input, sourceLineId);
  if (!details) throw new RebalanceError('STALE_PROPOSAL');
  if (qty > details.maxQty) throw new RebalanceError('TRANSFER_STOCK_RESERVED');
}
