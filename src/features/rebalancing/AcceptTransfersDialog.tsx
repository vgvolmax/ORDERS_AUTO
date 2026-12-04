import { Dialog } from '../../components/Dialog';
import { Alert, Button } from '../../components/ui';
import { money } from '../demand/DemandPage';

export interface AcceptanceScopeSummary {
  donor: string;
  recipients: string[];
  skuCount: number;
  amount: number | null;
  missingPriceLineCount: number;
}

export function AcceptTransfersDialog({
  kind,
  count,
  hiddenLines = 0,
  scopeSummary,
  busy,
  blocked,
  error,
  onConfirm,
  onClose,
}: {
  kind: 'accept' | 'revoke';
  count: number;
  hiddenLines?: number;
  scopeSummary?: AcceptanceScopeSummary | undefined;
  busy: boolean;
  blocked: boolean;
  error: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      title={kind === 'accept' ? 'Провести выбранные перемещения' : 'Отменить проведение перемещений'}
      onClose={() => {
        if (!busy) onClose();
      }}
      actions={
        <>
          <Button className="secondary" onClick={onClose} disabled={busy}>Отмена</Button>
          <Button disabled={busy || blocked} onClick={onConfirm}>
            {busy ? 'Сохранение…' : kind === 'accept' ? 'Провести перемещения' : 'Отменить проведение'}
          </Button>
        </>
      }
    >
      <p>Строк к {kind === 'accept' ? 'проведению' : 'отмене'} · {count}</p>
      {scopeSummary && (
        <p className="acceptance-scope">
          Отправители · {scopeSummary.donor}<br />
          Получатели · {scopeSummary.recipients.join(', ')}<br />
          SKU · {scopeSummary.skuCount}<br />
          Сумма по справочным ценам MIN/MAX · {scopeSummary.amount === null
            ? 'неизвестна'
            : money(scopeSummary.amount)}
          {scopeSummary.missingPriceLineCount > 0 &&
            ` · строк без цены: ${scopeSummary.missingPriceLineCount}`}
        </p>
      )}
      {hiddenLines > 0 && <Alert tone="warning">Строки, скрытые фильтрами, тоже входят в эту операцию · {hiddenLines}</Alert>}
      <p>Общие перемещения обновятся после сохранения. Чтобы учесть изменения в закупке, пересчитайте заказы отдельно.</p>
      {error && <Alert tone="danger">{error}</Alert>}
    </Dialog>
  );
}
