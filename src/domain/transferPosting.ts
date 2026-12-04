import { WorkspaceConflictError, type RebalanceWorkspace } from './workspace';

export const postingMessage = 'Сохраняются перемещения. Просмотр доступен, изменения можно внести после сохранения.';
export const recalculateMessage = 'Есть новые перемещения. Сначала пересчитайте заказы.';

export function ordersNeedRecalculation(rebalance: RebalanceWorkspace): boolean {
  return rebalance.ordersApplied !== undefined &&
    rebalance.ordersApplied.revision !== rebalance.acceptedRevision;
}

export function appliedTransfers(rebalance: RebalanceWorkspace) {
  return rebalance.ordersApplied?.transfers ?? rebalance.accepted;
}

export function activeTransferPosting(rebalance: RebalanceWorkspace) {
  const posting = rebalance.transferPosting;
  return posting && posting.expiresAt > Date.now() ? posting : undefined;
}

export function assertTransferPostingAvailable(rebalance: RebalanceWorkspace, token?: string) {
  const posting = activeTransferPosting(rebalance);
  if (token && posting?.token !== token)
    throw new WorkspaceConflictError('Время сохранения истекло. Проверьте перемещения и повторите попытку.');
  if (posting && posting.token !== token)
    throw new WorkspaceConflictError(postingMessage);
}
