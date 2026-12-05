import { documentErrorCode } from './documentValue';
import { quantityKey, type QuantityAddress, type QuantityEdit } from './editableCells';

export type QuantityDraft = {
  phase: 'opening' | 'editing' | 'saving' | 'lost' | 'error';
  text: string;
  value: number;
  error?: string;
};

export function createQuantityEditor(
  begin: (address: QuantityAddress, onLost: (error: Error) => void) => Promise<QuantityEdit>,
  setDraft: (id: string, discard?: () => void) => void,
) {
  const drafts = new Map<string, { draft: QuantityDraft; edit?: QuantityEdit }>();
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach(listener => listener());
  const get = (address: QuantityAddress) => drafts.get(quantityKey(address))?.draft;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Количество не сохранено.';

  function cancel(address: QuantityAddress) {
    const key = quantityKey(address);
    const entry = drafts.get(key);
    if (!entry || entry.draft.phase === 'saving') return;
    drafts.delete(key);
    setDraft(key);
    void entry.edit?.cancel().catch(() => undefined);
    publish();
  }
  return {
    get,
    hasDirty: () => [...drafts.values()].some(entry => entry.draft.text !== String(entry.draft.value)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async open(address: QuantityAddress, oldValue: number) {
      const key = quantityKey(address);
      const entry: { draft: QuantityDraft; edit?: QuantityEdit } = {
        draft: { phase: 'opening', value: oldValue, text: String(oldValue) },
      };
      if (drafts.has(key)) return;
      drafts.set(key, entry);
      setDraft(key, () => cancel(address));
      publish();
      try {
        const edit = await begin(address, (error) => {
          if (drafts.get(key) !== entry || entry.draft.phase === 'saving') return;
          entry.draft = { ...entry.draft, phase: 'lost', error: errorMessage(error) };
          publish();
        });
        if (drafts.get(key) !== entry || entry.draft.phase === 'lost') {
          await edit.cancel().catch(() => undefined);
          return;
        }
        entry.edit = edit;
        entry.draft = { phase: 'editing', text: String(edit.value), value: edit.value };
      } catch (error) {
        if (drafts.get(key) !== entry) return;
        setDraft(key);
        entry.draft = { ...entry.draft, phase: 'error', error: errorMessage(error) };
        if (documentErrorCode(error) === 'FIELD_BUSY') {
          drafts.delete(key);
          publish();
          return 'busy' as const;
        }
      }
      publish();
    },
    change(address: QuantityAddress, text: string) {
      const entry = drafts.get(quantityKey(address));
      if (!entry || entry.draft.phase !== 'editing') return;
      entry.draft = { phase: 'editing', value: entry.draft.value, text };
      publish();
    },
    async save(address: QuantityAddress) {
      const key = quantityKey(address);
      const entry = drafts.get(key);
      if (!entry?.edit || entry.draft.phase !== 'editing') return;
      entry.draft = { ...entry.draft, phase: 'saving' };
      publish();
      try {
        await entry.edit.save(Number(entry.draft.text));
        drafts.delete(key);
        setDraft(key);
      } catch (error) {
        const lost = ['LEASE_LOST', 'RECORD_CHANGED', 'FIELD_REVISION_CHANGED'].includes(String(documentErrorCode(error)));
        entry.draft = { ...entry.draft, phase: lost ? 'lost' : 'editing', error: errorMessage(error) };
      }
      publish();
    },
    cancel,
  };
}

export type QuantityEditor = ReturnType<typeof createQuantityEditor>;
