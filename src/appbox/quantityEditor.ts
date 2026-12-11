import { documentErrorCode } from './documentValue';
import { quantityKey, type QuantityAddress, type QuantityEdit } from './editableCells';

export type QuantityDraft = {
  phase: 'opening' | 'editing' | 'saving' | 'lost' | 'error';
  text: string;
  value: number;
  error?: string;
};

type Entry = {
  draft: QuantityDraft;
  edit?: QuantityEdit;
  detached?: boolean;
  interrupted?: QuantityDraft;
  lostWhileSaving?: Error;
};

export function createQuantityEditor(
  begin: (address: QuantityAddress, onLost: (error: Error) => void) => Promise<QuantityEdit>,
  setDraft: (id: string, discard?: () => void) => void,
) {
  const drafts = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach(listener => listener());
  const get = (address: QuantityAddress) => drafts.get(quantityKey(address))?.draft;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Количество не сохранено.';
  const isDirty = ({ draft }: Entry) => draft.text !== String(draft.value);

  function cancel(address: QuantityAddress) {
    const key = quantityKey(address);
    const entry = drafts.get(key);
    if (!entry || entry.draft.phase === 'saving') return;
    drafts.delete(key);
    setDraft(key);
    void entry.edit?.cancel().catch(() => undefined);
    publish();
  }
  function detach(address: QuantityAddress) {
    const entry = drafts.get(quantityKey(address));
    if (!entry || entry.draft.phase === 'lost') return;
    if (entry.interrupted) {
      entry.draft = entry.interrupted;
      delete entry.interrupted;
      publish();
      return;
    }
    if (entry.draft.phase === 'saving') {
      entry.detached = true;
      return;
    }
    if (entry.draft.text === String(entry.draft.value)) {
      cancel(address);
      return;
    }
    void entry.edit?.cancel().catch(() => undefined);
    delete entry.edit;
    entry.draft = { ...entry.draft, phase: 'lost', error: 'Правка прервана. Откройте поле заново.' };
    publish();
  }
  return {
    get,
    hasDirty: () => [...drafts.values()].some(isDirty),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async open(address: QuantityAddress, oldValue: number) {
      const key = quantityKey(address);
      const previous = drafts.get(key)?.draft;
      if (previous && previous.phase !== 'lost') return;
      const entry: Entry = {
        draft: previous ? { ...previous, phase: 'opening' } : { phase: 'opening', value: oldValue, text: String(oldValue) },
        ...(previous && { interrupted: previous }),
      };
      drafts.set(key, entry);
      publish();
      try {
        const edit = await begin(address, (error) => {
          if (drafts.get(key) !== entry) return;
          if (entry.draft.phase === 'saving') {
            entry.lostWhileSaving = error;
            return;
          }
          entry.draft = { ...entry.draft, phase: 'lost', error: errorMessage(error) };
          publish();
        });
        if (drafts.get(key) !== entry || entry.draft.phase === 'lost') {
          await edit.cancel().catch(() => undefined);
          return;
        }
        entry.edit = edit;
        delete entry.interrupted;
        entry.draft = { phase: 'editing', text: String(edit.value), value: edit.value };
        if (previous && previous.text !== String(previous.value)) setDraft(key);
      } catch (error) {
        if (drafts.get(key) !== entry || entry.draft.phase === 'lost') return;
        if (entry.interrupted) {
          entry.draft = { ...entry.interrupted, error: errorMessage(error) };
          delete entry.interrupted;
          publish();
          return;
        }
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
      const dirty = isDirty(entry);
      entry.draft = { phase: 'editing', value: entry.draft.value, text };
      if (dirty !== isDirty(entry)) {
        const key = quantityKey(address);
        if (dirty) setDraft(key);
        else setDraft(key, () => cancel(address));
      }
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
        const lost = entry.lostWhileSaving || ['LEASE_LOST', 'RECORD_CHANGED', 'FIELD_REVISION_CHANGED']
          .includes(String(documentErrorCode(error)));
        if (lost) {
          void entry.edit.cancel().catch(() => undefined);
          delete entry.edit;
        }
        entry.draft = { ...entry.draft, phase: lost ? 'lost' : 'editing', error: errorMessage(entry.lostWhileSaving ?? error) };
        if (entry.detached && !lost) detach(address);
      }
      publish();
    },
    cancel,
    detach,
  };
}

export type QuantityEditor = ReturnType<typeof createQuantityEditor>;
