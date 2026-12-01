import type { WorkingDocumentBridge } from './documentValue';

interface CostPage {
  id: string;
  revision: number;
  items: Array<{ values: Record<string, unknown> }>;
  next: string | null;
}

type CostSource = {
  source(name: string, page?: { after: string; sourceId: string; revision: number }): Promise<CostPage>;
};

export async function readUnitkaCosts(api: CostSource, signal?: AbortSignal) {
  const name = 'unitka_costs';
  const costs = new Map<string, number>();
  const seen = new Set<string>();
  const first = await api.source(name);
  for (let page = first; ; ) {
    signal?.throwIfAborted();
    if (page.id !== first.id || page.revision !== first.revision)
      throw new Error('Себестоимость изменилась во время чтения. Обновите список.');
    for (const { values } of page.items) {
      const sku = typeof values.sku === 'string' ? values.sku.trim() : '';
      if (!sku) continue;
      if (seen.has(sku)) {
        costs.delete(sku);
        continue;
      }
      seen.add(sku);
      if (typeof values.cost === 'number' && Number.isFinite(values.cost) && values.cost >= 0)
        costs.set(sku, values.cost);
    }
    if (!page.next) return costs;
    page = await api.source(name, { after: page.next, sourceId: page.id, revision: page.revision });
  }
}

export function unitkaCostForArticle(costs: ReadonlyMap<string, number>, article: string | null) {
  return article ? costs.get(article.trim()) : undefined;
}

export function unitkaSource() {
  return (window as Window & { AppBoxWorkingDocument?: WorkingDocumentBridge }).AppBoxWorkingDocument;
}
