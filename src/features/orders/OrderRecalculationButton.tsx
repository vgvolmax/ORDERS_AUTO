import { useState } from 'react';
import { useStore, type AppState } from '../../app/appStore';
import { prepareOrderRecalculation } from '../../app/rebalanceActions';
import { Alert, Button } from '../../components/ui';
import { activeTransferPosting, ordersNeedRecalculation } from '../../domain/transferPosting';
import { WorkspaceConflictError } from '../../domain/workspace';

export function OrderRecalculationButton({
  label,
  disabled = false,
  onApplied,
}: {
  label: string;
  disabled?: boolean;
  onApplied: () => void;
}) {
  const { state, set, commit, saving, shared } = useStore();
  const [recalculating, setRecalculating] = useState(false);
  const [error, setError] = useState('');
  const readOnly = shared?.sessionEditable === false || shared?.editable === false;
  if (readOnly || !ordersNeedRecalculation(state.rebalance)) return null;

  const blocked = disabled || saving || Boolean(shared?.actionBlocked) || recalculating || Boolean(activeTransferPosting(state.rebalance));
  async function recalculate(trigger: HTMLButtonElement) {
    if (blocked) return;
    const hadFocus = document.activeElement === trigger;
    setRecalculating(true);
    setError('');
    try {
      shared?.checkAction?.();
      const patch = (current: AppState): Partial<AppState> => {
        if (
          current.workspaceId !== state.workspaceId ||
          current.snapshotId !== state.snapshotId ||
          current.rebalance.acceptedRevision !== state.rebalance.acceptedRevision ||
          activeTransferPosting(current.rebalance)
        )
          throw new WorkspaceConflictError();

        const { patch, affectedOrderIds, clearedEditCount } = prepareOrderRecalculation(current);
        if (!patch.rebalance) return {};
        return {
          ...patch,
          toast: `Заказы пересчитаны. Изменилось заказов · ${affectedOrderIds.length}.${
            clearedEditCount > 0 ? ` Сброшено ручных количеств · ${clearedEditCount}.` : ''
          }`,
        };
      };
      if (commit) await commit(patch);
      else set(patch);
      if (hadFocus && (document.activeElement === trigger || document.activeElement === document.body))
        onApplied();
    } catch (reason) {
      setError(reason instanceof WorkspaceConflictError ? reason.message
        : 'Не удалось пересчитать заказы. Сохранён предыдущий расчёт.');
    } finally {
      setRecalculating(false);
    }
  }

  return (
    <div>
      <Button disabled={blocked} aria-busy={recalculating} onClick={(event) => void recalculate(event.currentTarget)}>
        {recalculating ? 'Пересчитываем заказы…' : label}
      </Button>
      {error && <Alert tone="danger">{error}</Alert>}
    </div>
  );
}
