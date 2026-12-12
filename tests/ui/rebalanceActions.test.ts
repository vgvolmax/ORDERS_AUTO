import { describe, expect, it, vi } from 'vitest';
import { createInitialState } from '../../src/app/initialState';
import { createWorkspaceSession, stateFromWorkspace, workspaceFromState } from '../../src/app/workspaceSession';
import {
  createProposal,
  prepareOrderRecalculation,
  prepareAcceptedChange,
  prepareTransferQuantityEdit,
  prepareTransferSelection,
  transferQuantitiesMatch,
  validateTransferRestoration,
} from '../../src/app/rebalanceActions';
import { seedSupplierAssignments } from '../../src/domain/supplierAssignments';
import { WorkspaceConflictError } from '../../src/domain/workspace';
import { ordersNeedRecalculation, postingMessage } from '../../src/domain/transferPosting';
import { derive } from '../../src/app/selectors';
import { snapshot, config } from '../fixtures/rebalanceFixtures';
function state() {
  const s = createInitialState({ snapshotId: 'snapshot-1' }),
    data = snapshot();
  s.minMax = {
    skus: [
      {
        code: '00001',
        name: 'Товар',
        article: null,
        referencePrice: 100,
        reportedTotalStock: null,
      },
    ],
    branches: data.branches.map((b) => b.name),
    branchStocks: data.stocks.map((r) => ({
      skuCode: r.skuCode,
      branch: data.branches.find((b) => b.id === r.branchId)!.name,
      stock: r.stock,
      min: r.min,
      max: r.max,
    })),
  };
  s.suppliers = {
    suppliers: ['ИП Баранов Роман Борисович'],
    history: [
      {
        skuCode: '00001',
        supplier: 'ИП Баранов Роман Борисович',
        skuName: 'Товар',
        unit: 'шт',
        purchaseQty: 1,
        purchaseAmount: 100,
        weightedUnitCost: 100,
      },
    ],
  };
  s.supplierAssignments = seedSupplierAssignments(s.suppliers.history);
  s.rebalance = {
    ...s.rebalance,
    registry: data.branches,
    policies: [{ skuCode: '00001', unit: 'шт', quantityStep: 1 }],
    config: config({ receiverPct: 25 }),
  };
  s.rebalance.proposal = createProposal(s);
  return s;
}
describe('durable accepted transfer app commands', () => {
  it('refuses to post a different transfer quantity than the operator reviewed', () => {
    const current = state();
    const line = current.rebalance.proposal!.transfers[0]!;
    const expectedQuantities = new Map([[line.sourceLineId, line.qty]]);
    expect(transferQuantitiesMatch(current, expectedQuantities)).toBe(true);
    const changed = { ...current, ...prepareTransferQuantityEdit(current, line.sourceLineId, line.qty - 1) };
    expect(transferQuantitiesMatch(changed, expectedQuantities)).toBe(false);
    expect(() => prepareAcceptedChange(changed, {
      kind: 'accept', ids: [line.sourceLineId], expectedRevision: 0, expectedQuantities,
    })).toThrow(/REVISION_CONFLICT/);
    expect(changed.rebalance.accepted).toEqual([]);
  });

  it('preserves independent selections by three editors of the same proposal', async () => {
    const initial = state();
    initial.workspaceRevision = 1;
    const proposal = initial.rebalance.proposal!;
    const first = proposal.transfers[0]!;
    proposal.transfers = ['a', 'b', 'c'].map(sourceLineId => ({ ...first, sourceLineId }));
    let stored = structuredClone(initial);
    const sessions = proposal.transfers.map(() => createWorkspaceSession({
      initial: structuredClone(initial),
      publish() {},
      async save(value, expected) {
        if (expected !== stored.workspaceRevision) throw new WorkspaceConflictError();
        stored = stateFromWorkspace(value);
      },
      loadLatest: async () => structuredClone(stored),
    }));
    await Promise.all(sessions.map((session, index) => session.commit(
      current => prepareTransferSelection(current, proposal.runId, new Map([[proposal.transfers[index]!.sourceLineId, true]])),
      (_before, latest) => expect(latest.rebalance.proposal?.runId).toBe(proposal.runId),
    )));
    expect([...stored.rebalance.selectedLineIds].sort()).toEqual(['a', 'b', 'c']);
    expect(stored.workspaceRevision).toBe(4);
  });
  it('posts atomically and updates orders only on explicit recalculation', async () => {
    const initial = state(),
      line = initial.rebalance.proposal!.transfers[0]!,
      changes: unknown[] = [];
    let fail = true;
    const session = createWorkspaceSession({
      initial,
      save: async () => {
        if (fail) throw new Error('quota');
      },
      publish: (s) => changes.push(s),
    });
    const command = (s: typeof initial) =>
      prepareAcceptedChange(s, {
        kind: 'accept',
        ids: [line.sourceLineId],
        expectedRevision: 0,
      }).patch;
    await expect(session.commit(command)).rejects.toThrow('quota');
    expect(session.getState().rebalance.accepted).toEqual([]);
    expect(derive(session.getState()).projection.orders[0]!.totalQty).toBe(50);
    fail = false;
    await session.commit(command);
    expect(session.getState().rebalance.accepted).toHaveLength(1);
    expect(derive(session.getState()).projection.orders[0]!.totalQty).toBe(50);
    expect(session.getState().rebalance.postedAt).toBeTruthy();
    const reloaded = stateFromWorkspace(workspaceFromState(session.getState()));
    expect(derive(reloaded).projection.orders[0]!.totalQty).toBe(50);
    await session.commit((current) => prepareOrderRecalculation(current).patch);
    expect(derive(session.getState()).projection.orders[0]!.totalQty).toBe(30);
    expect(session.getState().rebalance.ordersApplied?.at).toBeTruthy();
    expect(prepareOrderRecalculation(session.getState()).patch).toEqual({});
    expect(changes).toHaveLength(2);
  });
  it('publishes the accepted movement once in AppBox without a client-clock reservation', async () => {
    const initial = state();
    const save = vi.fn(async () => {});
    const session = createWorkspaceSession({initial, atomicPosting:true, save, publish() {}});
    await session.postTransfers(initial.workspaceRevision, current => prepareAcceptedChange(current, {
      kind: 'accept', ids: [current.rebalance.proposal!.transfers[0]!.sourceLineId], expectedRevision: 0,
    }).patch);
    expect(save).toHaveBeenCalledTimes(1);
    expect(session.getState().workspaceRevision).toBe(initial.workspaceRevision + 1);
    expect(session.getState().rebalance.transferPosting).toBeUndefined();
    expect(session.getState().rebalance.accepted).toHaveLength(1);
    await expect(session.postTransfers(initial.workspaceRevision, () => ({}))).rejects.toThrow(WorkspaceConflictError);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('shares the posting lock, blocks a competing writer and releases it with the movements', async () => {
    const initial = state();
    let stored = structuredClone(initial);
    let releaseFinalSave!: () => void;
    let reportLocked!: () => void;
    const finalSave = new Promise<void>((resolve) => { releaseFinalSave = resolve; });
    const locked = new Promise<void>((resolve) => { reportLocked = resolve; });
    const makeSession = () => createWorkspaceSession({
      initial: structuredClone(initial),
      async save(workspace, expected) {
        if (expected !== stored.workspaceRevision) throw new WorkspaceConflictError();
        if (workspace.data.rebalance.acceptedRevision === 1) await finalSave;
        stored = stateFromWorkspace(workspace);
        if (stored.rebalance.transferPosting) reportLocked();
      },
      publish() {},
    });
    const first = makeSession(), second = makeSession();
    const post = (s: typeof initial) => prepareAcceptedChange(s, {
      kind: 'accept',
      ids: [s.rebalance.proposal!.transfers[0]!.sourceLineId],
      expectedRevision: 0,
    }).patch;
    const inProgress = first.postTransfers(initial.workspaceRevision, post);
    await locked;
    try {
      await expect(second.postTransfers(initial.workspaceRevision, post)).rejects.toThrow(WorkspaceConflictError);
      await second.synchronize(async () => structuredClone(stored));
      expect(second.getState().rebalance.accepted).toHaveLength(0);
      await expect(second.commit({ reviewedOrderIds: ['order'] })).rejects.toThrow(postingMessage);
    } finally {
      releaseFinalSave();
    }
    await inProgress;
    await second.synchronize(async () => structuredClone(stored));
    expect(second.getState().rebalance.transferPosting).toBeUndefined();
    expect(second.getState().rebalance.accepted).toHaveLength(1);
    expect(ordersNeedRecalculation(second.getState().rebalance)).toBe(true);
  });

  it('renews a lease that expired while the initial document write was being prepared', async () => {
    const initial = state();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const revisions: number[] = [];
    try {
      const session = createWorkspaceSession({ initial, publish() {}, save: async (w) => {
        revisions.push(w.revision);
        if (revisions.length === 1) clock.mockReturnValue(130000);
      } });
      await session.postTransfers(initial.workspaceRevision, (s) => prepareAcceptedChange(s, {
        kind: 'accept', expectedRevision: 0, ids: [s.rebalance.proposal!.transfers[0]!.sourceLineId],
      }).patch);
      expect(revisions).toHaveLength(3);
      expect(session.getState().rebalance.accepted).toHaveLength(1);
      expect(session.getState().rebalance.transferPosting).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it('releases a failed posting and can replace a lock left by a closed tab', async () => {
    const initial = state();
    initial.rebalance.transferPosting = { token: 'closed', expiresAt: Date.now() - 1 };
    const session = createWorkspaceSession({ initial, save: async () => {}, publish() {} });
    await expect(session.postTransfers(initial.workspaceRevision, () => {
      throw new Error('invalid selection');
    })).rejects.toThrow('invalid selection');
    expect(session.getState().rebalance.transferPosting).toBeUndefined();
    expect(session.getState().rebalance.acceptedRevision).toBe(0);
  });

  it('preserves accepted movements during recalculation, rejects old revisions and permits changed search conditions', () => {
    const initial = state(),
      line = initial.rebalance.proposal!.transfers[0]!;
    const accepted = prepareAcceptedChange(initial, {
      kind: 'accept',
      ids: [line.sourceLineId],
      expectedRevision: 0,
    });
    const next = { ...initial, ...accepted.patch };
    expect(createProposal(next).transfers).toEqual([]);
    expect(next.rebalance.accepted).toHaveLength(1);
    expect(() =>
      prepareAcceptedChange(next, {
        kind: 'revoke',
        ids: ['t'],
        expectedRevision: 0,
      }),
    ).toThrow('REVISION_CONFLICT');
    initial.rebalance.config = config({ receiverPct: 0 });
    expect(() =>
      prepareAcceptedChange(initial, {
        kind: 'accept',
        ids: [line.sourceLineId],
        expectedRevision: 0,
      }),
    ).not.toThrow();
  });
});

function multiDirectionState() {
  const s = structuredClone(state());
  s.minMax!.branches.push('Второй донор', 'Второй получатель');
  s.rebalance.registry.push(
    { id: 'D2', name: 'Второй донор', active: true, aliases: [] },
    { id: 'R2', name: 'Второй получатель', active: true, aliases: [] },
  );
  Object.assign(s.minMax!.branchStocks[0]!, { stock: 24, min: 8, max: 8 });
  Object.assign(s.minMax!.branchStocks[1]!, { stock: 0, min: 10, max: 10 });
  s.minMax!.branchStocks.push(
    { skuCode: '00001', branch: 'Второй донор', stock: 14, min: 10, max: 10 },
    { skuCode: '00001', branch: 'Второй получатель', stock: 0, min: 10, max: 10 },
  );
  s.rebalance.config = config({
    transferAmountFilter: { enabled: true, threshold: 300 },
    routeConfig: { mode: 'SELECTIVE', pairs: [
      { branchAId: 'D', branchBId: 'R', direction: 'A_TO_B' },
      { branchAId: 'D', branchBId: 'R2', direction: 'A_TO_B' },
      { branchAId: 'D2', branchBId: 'R', direction: 'A_TO_B' },
    ] },
  });
  s.rebalance.proposal = createProposal(s);
  return s;
}

describe('operator changes to proposed quantities', () => {
  it.each([true, false])('accepts untouched routes in either order after a manual increase (edited first: %s)', (editedFirst) => {
    let s = multiDirectionState();
    const [main, otherOut, otherIn] = [['D', 'R'], ['D', 'R2'], ['D2', 'R']].map(([from, to]) =>
      s.rebalance.proposal!.transfers.find((t) => t.fromBranchId === from && t.toBranchId === to)!,
    );
    expect([main!.qty, otherOut!.qty, otherIn!.qty]).toEqual([6, 10, 4]);
    expect(() => prepareTransferQuantityEdit(s, main!.sourceLineId, 15)).toThrow('TRANSFER_STOCK_RESERVED');
    s = { ...s, ...prepareTransferQuantityEdit(s, main!.sourceLineId, 14) };
    expect(derive(s).purchaseDemand.find((row) => row.branch === 'Получатель')!.purchaseQty).toBe(10);
    expect(s.rebalance.proposal!.transfers.find((t) => t.sourceLineId === main!.sourceLineId)).toMatchObject({ qty: 14, originalQty: 6 });
    const ordered = editedFirst ? [main!, otherOut!, otherIn!] : [otherOut!, otherIn!, main!];
    for (const line of ordered) {
      s = { ...s, ...prepareAcceptedChange(s, { kind: 'accept', ids: [line.sourceLineId], expectedRevision: s.rebalance.acceptedRevision }).patch };
    }
    expect(s.rebalance.accepted.find((t) => t.sourceLineId === main!.sourceLineId)).toMatchObject({ qty: 14, originalQty: 6 });
    s = { ...s, ...prepareOrderRecalculation(s).patch };
    expect(derive(s).purchaseDemand.map((row) => [row.branch, row.projectedStock, row.purchaseQty])).toEqual([
      ['Донор', 0, 8], ['Получатель', 18, 0], ['Второй донор', 10, 0], ['Второй получатель', 10, 0],
    ]);
    expect(createProposal(s).exclusions.every((issue) => !issue.code.startsWith('ACCEPTED_CAP'))).toBe(true);
  });

  it('accepts an edited line below a changed search threshold and preserves quantities on reload', () => {
    let s = multiDirectionState();
    const line = s.rebalance.proposal!.transfers.find((t) => t.fromBranchId === 'D' && t.toBranchId === 'R')!;
    s.rebalance.config.transferAmountFilter = { enabled: true, threshold: 700 };
    s = { ...s, ...prepareTransferQuantityEdit(s, line.sourceLineId, 2) };
    s = stateFromWorkspace(workspaceFromState(s));
    expect(s.rebalance.proposal!.transfers.find((t) => t.sourceLineId === line.sourceLineId)).toMatchObject({ qty: 2, originalQty: 6 });
    const patch = prepareAcceptedChange(s, { kind: 'accept', ids: [line.sourceLineId], expectedRevision: 0 }).patch;
    expect(patch.rebalance!.accepted[0]).toMatchObject({ qty: 2, originalQty: 6 });
  });

  it('frees rejected quantities and blocks restoring a direction if it now exceeds physical stock', () => {
    let s = multiDirectionState();
    const main = s.rebalance.proposal!.transfers.find((t) => t.fromBranchId === 'D' && t.toBranchId === 'R')!;
    const other = s.rebalance.proposal!.transfers.find((t) => t.toBranchId === 'R2')!;
    s.rebalance.rejectedLineIds = [other.sourceLineId];
    s = { ...s, ...prepareTransferQuantityEdit(s, main.sourceLineId, 24) };
    expect(() => validateTransferRestoration(s, other.sourceLineId, [])).toThrow('TRANSFER_STOCK_RESERVED');
    expect(s.rebalance.rejectedLineIds).toEqual([other.sourceLineId]);
    s = { ...s, ...prepareTransferQuantityEdit(s, main.sourceLineId, 14) };
    expect(() => validateTransferRestoration(s, other.sourceLineId, [])).not.toThrow();
  });
});
