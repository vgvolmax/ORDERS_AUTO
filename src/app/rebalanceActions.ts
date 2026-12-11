import type { AppState } from './appStore';
import { freezeAcceptedDocuments } from './acceptedDocumentContext';
import { derive, getRebalanceSnapshot, purchasingWithPostedTransfers } from './selectors';
import { hasIncompatibleTransferQuantities } from './quantityPolicies';
import {
  ALGORITHM_VERSION,
  acceptTransfers,
  branchParticipationFingerprint,
  revokeTransfers,
  calculateRebalance,
  rebalanceConfigFingerprint,
  RebalanceError,
  type RebalanceProposal,
} from '../domain/rebalancing';
import { buildAcceptedTransferStatePatch } from '../domain/rebalanceWorkflow';
import { ordersNeedRecalculation } from '../domain/transferPosting';
import {
  assertEditableTransferQuantity,
  type TransferQuantityInput,
} from '../domain/rebalancing/manualTransferQuantity';

export function createProposal(state: AppState): RebalanceProposal {
  const snapshot = derive(state).snapshot?.snapshot;
  if (!snapshot) throw new Error('Сначала загрузите оба отчёта');
  const config = structuredClone(state.rebalance.config);
  return {
    ...calculateRebalance(snapshot, config, state.rebalance.accepted),
    runId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    snapshotId: state.snapshotId,
    baseAcceptedRevision: state.rebalance.acceptedRevision,
    configFingerprint: rebalanceConfigFingerprint(config),
    config,
  };
}

function editableTransfer(state: AppState, sourceLineId: string) {
  const report = getRebalanceSnapshot(state)?.snapshot;
  const snapshot = report?.snapshot;
  const { proposal, accepted, rejectedLineIds, config } = state.rebalance;
  const line = proposal?.transfers.find((t) => t.sourceLineId === sourceLineId);
  if (
    !snapshot || !proposal || !line ||
    proposal.snapshotId !== snapshot.snapshotId ||
    proposal.algorithmVersion !== ALGORITHM_VERSION ||
    proposal.participationFingerprint !== branchParticipationFingerprint(snapshot.branches) ||
    hasIncompatibleTransferQuantities([line], report.issues)
  ) throw new RebalanceError('STALE_PROPOSAL');
  const input: TransferQuantityInput = { snapshot, proposal, accepted, rejectedLineIds, config };
  return { input, line };
}

export function prepareTransferQuantityEdit(
  state: AppState,
  sourceLineId: string,
  qty: number,
): Partial<AppState> {
  const { input, line } = editableTransfer(state, sourceLineId);
  if (input.rejectedLineIds.includes(sourceLineId))
    throw new RebalanceError('STALE_PROPOSAL');
  assertEditableTransferQuantity(input, sourceLineId, qty);
  if (line.qty === qty) return {};
  const { originalQty = line.qty, ...base } = line;
  const updated = qty === originalQty ? { ...base, qty } : { ...base, qty, originalQty };
  return {
    rebalance: {
      ...state.rebalance,
      proposal: {
        ...input.proposal,
        transfers: input.proposal.transfers.map((t) => t === line ? updated : t),
      },
    },
  };
}

export function validateTransferRestoration(
  state: AppState,
  sourceLineId: string,
  rejectedLineIds: readonly string[],
): void {
  const { input, line } = editableTransfer(state, sourceLineId);
  assertEditableTransferQuantity({ ...input, rejectedLineIds }, sourceLineId, line.qty);
}

export function prepareTransferSelection(
  state: AppState,
  runId: string | undefined,
  changes: ReadonlyMap<string, boolean>,
): Partial<AppState> {
  const { proposal, selectedLineIds, rejectedLineIds, accepted } = state.rebalance;
  if (!proposal || proposal.runId !== runId) throw new RebalanceError('STALE_PROPOSAL');
  const unavailable = new Set(rejectedLineIds);
  for (const line of accepted) if (line.sourceRunId === runId) unavailable.add(line.sourceLineId);
  const available = new Set(proposal.transfers.map(line => line.sourceLineId));
  const selected = new Set(selectedLineIds);
  let changed = false;
  for (const [id, on] of changes) {
    if (!on) changed = selected.delete(id) || changed;
    else if (!selected.has(id) && available.has(id) && !unavailable.has(id)) {
      selected.add(id);
      changed = true;
    }
  }
  return changed ? { rebalance: { ...state.rebalance, selectedLineIds: [...selected] } } : {};
}

export function transferQuantitiesMatch(state: AppState, expected: ReadonlyMap<string, number>) {
  if (!expected.size) return true;
  let matched = 0;
  for (const { sourceLineId, qty } of state.rebalance.proposal?.transfers ?? []) {
    if (!expected.has(sourceLineId)) continue;
    if (expected.get(sourceLineId) !== qty) return false;
    matched++;
  }
  return matched === expected.size;
}

export function prepareAcceptedChange(
  state: AppState,
  command: {
    kind: 'accept' | 'revoke';
    ids: string[];
    expectedRevision: number;
    expectedQuantities?: ReadonlyMap<string, number>;
  },
  at = new Date().toISOString(),
): { patch: Partial<AppState> } {
  if (command.expectedQuantities && !transferQuantitiesMatch(state, command.expectedQuantities))
    throw new RebalanceError('REVISION_CONFLICT');
  const previous = derive(state),
    snapshot = previous.snapshot?.snapshot;
  if (!snapshot) throw new Error('Сначала загрузите оба отчёта');
  const common = {
    snapshot,
    currentAccepted: state.rebalance.accepted,
    currentRevision: state.rebalance.acceptedRevision,
    expectedRevision: command.expectedRevision,
  };
  const selected = new Set(command.ids);
  if (command.kind === 'accept' && !state.rebalance.proposal)
    throw new RebalanceError('STALE_PROPOSAL');
  if (command.kind === 'accept') {
    const proposal = state.rebalance.proposal!;
    const accepted = new Set(
      state.rebalance.accepted
        .filter((a) => a.sourceRunId === proposal.runId)
        .map((a) => a.sourceLineId),
    );
    const additions = proposal.transfers.filter(
      (t) => selected.has(t.sourceLineId) && !accepted.has(t.sourceLineId),
    );
    if (hasIncompatibleTransferQuantities(additions, previous.snapshot!.issues))
      throw new RebalanceError('STALE_PROPOSAL');
  }
  const change =
    command.kind === 'accept'
      ? acceptTransfers({
          ...common,
          currentProposal: state.rebalance.proposal!,
          selectedLineIds: command.ids,
          currentConfigFingerprint: rebalanceConfigFingerprint(
            state.rebalance.config,
          ),
          operatorReview: {
            config: state.rebalance.config,
            rejectedLineIds: state.rebalance.rejectedLineIds,
          },
          acceptedAt: at,
          transferIdBySourceLineId: Object.fromEntries(
            command.ids.map((id) => [id, crypto.randomUUID()]),
          ),
        })
      : revokeTransfers({ ...common, transferIds: command.ids });
  if (change.nextRevision === state.rebalance.acceptedRevision) return { patch: {} };
  const old = state.rebalance;
  const ordersApplied = ordersNeedRecalculation(old) ? old.ordersApplied! : {
    ...old.ordersApplied,
    revision: old.acceptedRevision,
    transfers: old.accepted,
  };
  const rebalance = {
    ...state.rebalance,
    accepted: freezeAcceptedDocuments(state, change.nextAccepted),
    acceptedRevision: change.nextRevision,
    postedAt: at,
    ordersApplied,
    selectedLineIds:
      command.kind === 'accept'
        ? state.rebalance.selectedLineIds.filter(
            (id) => !selected.has(id),
          )
        : state.rebalance.selectedLineIds,
  };
  return { patch: { rebalance } };
}

export function prepareOrderRecalculation(state: AppState, at = new Date().toISOString()) {
  if (!ordersNeedRecalculation(state.rebalance))
    return { patch: {}, clearedEditCount: 0, affectedOrderIds: [] };
  const previous = derive(state);
  const rebalance = {
    ...state.rebalance,
    ordersApplied: { revision: state.rebalance.acceptedRevision, at },
  };
  const workflow = buildAcceptedTransferStatePatch({
    previousDemand: previous.purchaseDemand,
    nextDemand: purchasingWithPostedTransfers(state, previous.originalDemand),
    previousProjection: previous.projection,
    resolutions: previous.resolutions,
    settings: state.settings,
    edits: state.edits,
    reviewedOrderIds: state.reviewedOrderIds,
    exportedOrderIds: state.exportedOrderIds,
  });
  return {
    patch: {
      rebalance,
      edits: workflow.edits,
      reviewedOrderIds: workflow.reviewedOrderIds,
      exportedOrderIds: workflow.exportedOrderIds,
    },
    clearedEditCount: workflow.clearedEditCount,
    affectedOrderIds: workflow.affectedOrderIds,
  };
}
