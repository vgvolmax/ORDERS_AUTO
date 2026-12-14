import { expect, it, vi } from 'vitest';
import { createQuantityEditor } from '../../src/appbox/quantityEditor';

const address = { kind: 'order', branch: 'Склад', skuCode: 'SKU1' } as const;

it('registers only changed input with the host and clears it when restored', async () => {
  const setDraft = vi.fn();
  const editor = createQuantityEditor(async () => ({ value: 15, save: async qty => qty, cancel: async () => {} }), setDraft);
  await editor.open(address, 15);
  expect(setDraft).not.toHaveBeenCalled();
  editor.change(address, '12');
  expect(setDraft).toHaveBeenLastCalledWith(expect.any(String), expect.any(Function));
  editor.change(address, '15');
  expect(setDraft).toHaveBeenLastCalledWith(expect.any(String));
});

it('retains the input after the lease is lost during a failed save', async () => {
  let lose!: (reason: Error) => void;
  const cancel = vi.fn(async () => {});
  const editor = createQuantityEditor(async (_address, onLost) => {
    lose = onLost;
    return { value: 15, cancel, async save() {
      lose(new Error('Захват истёк.'));
      throw new Error('Временно нет связи.');
    } };
  }, vi.fn());
  await editor.open(address, 15);
  editor.change(address, '12');
  await editor.save(address);
  expect(editor.get(address)).toMatchObject({ phase: 'lost', value: 15, text: '12', error: 'Захват истёк.' });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('binds draft text to the original order and releases it when the line disappears', async () => {
  const cancel = vi.fn(async () => {});
  const save = vi.fn(async (qty: number) => qty);
  const host = vi.fn();
  const editor = createQuantityEditor(async () => ({ value: 15, cancel, save }), host);
  const original = { ...address, orderId: 'А' };
  const moved = { ...address, orderId: 'Б' };
  await editor.open(original, 15);
  editor.change(original, '23');
  expect(editor.get(moved)).toBeUndefined();
  await editor.save(moved);
  expect(save).not.toHaveBeenCalled();
  expect(editor.reconcileOrders([])).toEqual(['SKU1']);
  expect(cancel).toHaveBeenCalledOnce();
  expect(editor.hasDirty()).toBe(false);
  expect(host).toHaveBeenLastCalledWith(expect.any(String));
  await editor.open(moved, 15);
  expect(editor.get(moved)?.text).toBe('15');
});

it('releases a late lease and forgets a failed in-flight edit of a removed order', async () => {
  const original = { ...address, orderId: 'А' };
  const cancel = vi.fn(async () => {});
  const edit = { value: 15, cancel, save: async () => { throw new Error('Rejected'); } };
  const editor = createQuantityEditor(async () => edit, vi.fn());
  const opening = editor.open(original, 15);
  editor.reconcileOrders([]);
  await opening;
  expect(cancel).toHaveBeenCalledOnce();
  await editor.open(original, 15);
  editor.change(original, '23');
  const saving = editor.save(original);
  editor.reconcileOrders([]);
  await saving;
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(editor.get(original)).toBeUndefined();
  expect(editor.hasDirty()).toBe(false);
});

it('keeps a transfer minimum local across navigation and resumes only under a fresh lease', async () => {
  const minimum = { kind: 'transfer-minimum' } as const;
  const cancel = vi.fn(async () => {});
  const save = vi.fn(async (qty: number) => qty);
  const begin = vi.fn(async () => ({ value: 10000, cancel, save }));
  const editor = createQuantityEditor(begin, vi.fn());
  await editor.open(minimum, 10000);
  editor.change(minimum, '7891');
  editor.detach(minimum);
  expect(cancel).toHaveBeenCalledOnce();
  expect(editor.hasDirty('orders')).toBe(false);
  expect(editor.hasDirty('rebalancing')).toBe(true);
  await editor.save(minimum);
  expect(save).not.toHaveBeenCalled();
  await editor.open(minimum, 10000);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(editor.get(minimum)).toMatchObject({ phase: 'editing', text: '7891' });
  await editor.save(minimum);
  expect(save).toHaveBeenCalledWith(7891);
});

it('shows a peer change when continuing a paused setting without replacing typed text', async () => {
  const minimum = { kind: 'transfer-minimum' } as const;
  let value = 10000;
  const editor = createQuantityEditor(async () => ({ value, cancel: async () => {}, save: async qty => qty }), vi.fn());
  await editor.open(minimum, value);
  editor.change(minimum, '7891');
  editor.detach(minimum);
  value = 8200;
  await editor.open(minimum, value);
  expect(editor.get(minimum)).toMatchObject({ text: '7891', value: 8200, error: expect.stringContaining('8200') });
  editor.cancel(minimum);
  expect(editor.hasDirty()).toBe(false);
});

it('resumes filtered transfer text under a fresh lease when nobody changed the quantity', async () => {
  const transfer = { kind: 'transfer', runId: 'run', sourceLineId: 'line' } as const;
  const save = vi.fn(async (qty: number) => qty);
  const begin = vi.fn(async () => ({ value: 15, cancel: async () => {}, save }));
  const editor = createQuantityEditor(begin, vi.fn());
  await editor.open(transfer, 15);
  editor.change(transfer, '14');
  editor.detach(transfer);
  await editor.open(transfer, 15);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(editor.get(transfer)).toMatchObject({ text: '14', phase: 'editing' });
  expect(save).not.toHaveBeenCalled();
  await editor.save(transfer);
  expect(save).toHaveBeenCalledWith(14);
});
