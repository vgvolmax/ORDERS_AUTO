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
