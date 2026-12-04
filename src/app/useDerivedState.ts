import { appliedTransfers } from '../domain/transferPosting';
import { useMemo } from 'react';
import type { AppState } from './appStore';
import { derive, type DerivedState } from './selectors';

/**
 * Recomputes the expensive purchasing projection only when business inputs change.
 * Local view state such as search/filter text must not trigger a full 30k-row
 * demand/supplier/order recalculation.
 */
export function useDerivedState(state: AppState): DerivedState {
  return useMemo(
    () => derive(state),
    [
      state.minMax,
      state.suppliers,
      state.minMaxIssues,
      state.supplierIssues,
      state.supplierAssignments,
      state.supplierContext,
      state.catalog,
      state.edits,
      state.settings,
      state.exportedOrderIds,
      state.reviewedOrderIds,
      state.snapshotId,
      appliedTransfers(state.rebalance),
      state.rebalance.accepted.some(({ qty }) => !Number.isInteger(qty))
        ? state.rebalance.accepted
        : null,
      state.rebalance.registry,
      state.rebalance.policies,
      state.rebalance.proposal,
    ],
  );
}
