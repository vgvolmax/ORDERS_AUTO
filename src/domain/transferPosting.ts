import { WorkspaceConflictError, type RebalanceWorkspace } from './workspace';

export const postingTimeoutMs = 120_000;
export const invoicePostingMessage = 'Сохраняется сверка. Просмотр доступен, изменения можно внести после сохранения.';
export const postingMessage = 'Сохраняются перемещения. Просмотр доступен, изменения можно внести после сохранения.';
export const unappliedTransferMessage = 'Изменения перемещений ещё не учтены в заказах';
export const recalculateMessage = `${unappliedTransferMessage}. Сначала пересчитайте заказы.`;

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

export function postingStatusMessage(posting: NonNullable<RebalanceWorkspace['transferPosting']>): string {
  return posting.kind === 'invoiceHistory' ? invoicePostingMessage : postingMessage;
}

export function assertTransferPostingAvailable(rebalance: RebalanceWorkspace, token?: string) {
  const posting = activeTransferPosting(rebalance);
  if (token && posting?.token !== token)
    throw new WorkspaceConflictError('Время сохранения истекло. Проверьте перемещения и повторите попытку.');
  if (posting && posting.token !== token)
    throw new WorkspaceConflictError(postingStatusMessage(posting));
}
