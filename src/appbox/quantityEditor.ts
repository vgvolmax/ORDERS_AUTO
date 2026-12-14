import type { Order } from '../domain/types';
import { documentErrorCode } from './documentValue';
import { quantityKey, type QuantityAddress, type QuantityEdit } from './editableCells';

export type QuantityDraft = {
  phase: 'opening' | 'editing' | 'saving' | 'lost' | 'error';
  text: string;
  value: number;
  error?: string;
  previousText?: string;
};

function draftKey(address: QuantityAddress) {
  return address.kind === 'order' ? JSON.stringify(['order', address.orderId, address.branch, address.skuCode])
    : quantityKey(address);
}

function isSetting(address: QuantityAddress) {
  return address.kind === 'order-minimum' || address.kind === 'transfer-minimum' || address.kind === 'transfer-condition';
}

type Entry = {
  address: QuantityAddress;
  discardAfterSave?: boolean;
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
  const get = (address: QuantityAddress) => drafts.get(draftKey(address))?.draft;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Количество не сохранено.';
  const isDirty = ({ draft }: Entry) => draft.text !== String(draft.value);

  function cancel(address: QuantityAddress) {
    const key = draftKey(address);
    const entry = drafts.get(key);
    if (!entry || entry.draft.phase === 'saving') return;
    drafts.delete(key);
    setDraft(key);
    void entry.edit?.cancel().catch(() => undefined);
    publish();
  }
  function detach(address: QuantityAddress) {
    const entry = drafts.get(draftKey(address));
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
    entry.draft = { ...entry.draft, phase: 'lost', error: isSetting(address)
      ? 'Значение ещё не сохранено.' : 'Правка прервана. Откройте поле заново.' };
    publish();
  }
  return {
    get,
    hasDirty: (page?: string) => [...drafts.values()].some(entry => {
      if (!isDirty(entry)) return false;
      if (!page || !isSetting(entry.address)) return true;
      return page === (entry.address.kind === 'order-minimum' ? 'orders' : 'rebalancing');
    }),
    // Compare against the entire drawer, including rows outside the virtual viewport.
    reconcileOrders(orders: readonly Order[]) {
      const removed: string[] = [];
      for (const entry of drafts.values()) {
        const { address } = entry;
        if (address.kind !== 'order' || entry.discardAfterSave) continue;
        const order = orders.find(item => item.id === address.orderId && item.branch === address.branch);
        if (order?.lines.some(line => line.skuCode === address.skuCode && !line.excluded)) continue;
        if (entry.draft.phase === 'saving') {
          // A submitted command still needs its receipt. Never describe it as cancelled.
          entry.discardAfterSave = true;
          continue;
        }
        if (isDirty(entry)) removed.push(address.skuCode);
        cancel(address);
      }
      return removed;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async open(address: QuantityAddress, oldValue: number) {
      const key = draftKey(address);
      const previous = drafts.get(key)?.draft;
      if (previous && previous.phase !== 'lost') return;
      const entry: Entry = {
        address,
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
        const modified = previous && previous.text !== String(previous.value);
        const changed = previous && previous.value !== edit.value;
        const resume = modified && (isSetting(address) || (address.kind === 'transfer' && !changed));
        entry.draft = { phase: 'editing', text: resume ? previous.text : String(edit.value), value: edit.value };
        if (modified && changed) {
          if (resume) entry.draft.error = `Коллега изменил значение на ${edit.value}. Проверьте ввод перед сохранением.`;
          else if (address.kind === 'transfer') {
            entry.draft.previousText = previous.text;
            entry.draft.error = `Коллега сохранил ${edit.value}. Ваш ввод: ${previous.text}.`;
          }
        }
        if (previous && !isDirty(entry)) setDraft(key);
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
      const entry = drafts.get(draftKey(address));
      if (!entry || entry.draft.phase !== 'editing') return;
      const dirty = isDirty(entry);
      entry.draft = { phase: 'editing', value: entry.draft.value, text };
      if (dirty !== isDirty(entry)) {
        const key = draftKey(address);
        if (dirty) setDraft(key);
        else setDraft(key, () => cancel(address));
      }
      publish();
    },
    async save(address: QuantityAddress) {
      const key = draftKey(address);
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
        if (entry.discardAfterSave) cancel(address);
        else if (entry.detached && !lost) detach(address);
      }
      publish();
    },
    close(address: QuantityAddress) {
      // Closing a drawer never cancels a submitted command or drops its receipt.
      const entry = drafts.get(draftKey(address));
      if (entry?.draft.phase === 'saving') entry.discardAfterSave = true;
      else cancel(address);
    },
    cancel,
    detach,
  };
}

export type QuantityEditor = ReturnType<typeof createQuantityEditor>;
