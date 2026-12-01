import { expect, it, vi } from 'vitest';
import { readUnitkaCosts, unitkaCostForArticle } from '../../src/appbox/unitkaCosts';

it('reads every page, preserves zero and leading zeros, and omits duplicate articles', async () => {
  const item = (sku: unknown, cost: unknown) => ({ values: { sku, cost } });
  const source = vi.fn()
    .mockResolvedValueOnce({ id: 'resource', revision: 3, next: 'page-2',
      items: [item('001', 0), item('DUP', 11), item('INVALID', '100')] })
    .mockResolvedValueOnce({ id: 'resource', revision: 3, next: null,
      items: [item('DUP', 12), item('002', 25), item(3, 5)] });
  const costs = await readUnitkaCosts({ source });
  expect(source.mock.calls).toEqual([
    ['unitka_costs'], ['unitka_costs', { after: 'page-2', sourceId: 'resource', revision: 3 }],
  ]);
  expect(unitkaCostForArticle(costs, ' 001 ')).toBe(0);
  expect(unitkaCostForArticle(costs, '1')).toBeUndefined();
  expect(unitkaCostForArticle(costs, 'DUP')).toBeUndefined();
  expect(unitkaCostForArticle(costs, '002')).toBe(25);
  expect(unitkaCostForArticle(costs, 'INVALID')).toBeUndefined();
});
