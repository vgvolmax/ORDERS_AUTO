import { useContext, useState } from 'react';
import { StoreContext } from '../app/appStore';
import type { QuantityAddress } from '../appbox/editableCells';
import { Dialog } from './Dialog';
import { Button } from './ui';

export function useCloseQuantityEditor(addresses: () => QuantityAddress[], onClose: () => void) {
  const editor = useContext(StoreContext)?.shared?.quantityEditor;
  const [confirm, setConfirm] = useState(false);
  function close(discard = false) {
    const cells = editor ? addresses() : [];
    if (cells.some(cell => editor?.get(cell)?.phase === 'saving')) return;
    if (!discard && cells.some(cell => {
      const draft = editor?.get(cell);
      return draft && draft.text !== String(draft.value);
    })) {
      setConfirm(true);
      return;
    }
    for (const cell of cells) editor?.cancel(cell);
    onClose();
  }
  return {
    close: () => close(),
    confirmation: confirm && <Dialog title="Закрыть карточку без сохранения?" onClose={() => setConfirm(false)}
      actions={<>
        <Button className="secondary" onClick={() => setConfirm(false)}>Продолжить редактирование</Button>
        <Button onClick={() => close(true)}>Закрыть без сохранения</Button>
      </>}>
      <p>Несохранённые правки количества будут сброшены.</p>
    </Dialog>,
  };
}
