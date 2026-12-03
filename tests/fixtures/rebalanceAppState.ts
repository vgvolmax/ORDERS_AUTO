import type { AppState } from '../../src/app/appStore';
import { prepareAcceptedChange, prepareOrderRecalculation } from '../../src/app/rebalanceActions';
import { seedSupplierAssignments } from '../../src/domain/supplierAssignments';
import { createInitialState } from '../../src/app/initialState';
export function rebalanceAppState() {
  const state = createInitialState({ page: 'rebalancing' });
  const branches = ['Донор А', 'Донор Б', 'Получатель'];
  state.minMax = {
    skus: [
      {
        code: 'SKU1',
        name: 'Товар для перемещения',
        article: 'A1',
        referencePrice: 100,
        reportedTotalStock: null,
      },
    ],
    branches,
    branchStocks: branches.map((branch, i) => ({
      skuCode: 'SKU1',
      branch,
      stock: [75, 95, 10][i]!,
      min: 20,
      max: 60,
    })),
  };
  state.suppliers = {
    suppliers: ['ИП Баранов Роман Борисович'],
    history: [
      {
        skuCode: 'SKU1',
        skuName: 'Товар для перемещения',
        supplier: 'ИП Баранов Роман Борисович',
        unit: 'шт',
        purchaseQty: 1,
        purchaseAmount: 100,
        weightedUnitCost: 100,
      },
    ],
  };
  state.supplierAssignments = seedSupplierAssignments(state.suppliers.history);
  state.rebalance.registry = branches.map((name, i) => ({
    id: `b${i}`,
    name,
    aliases: [],
    active: true,
  }));
  state.rebalance.policies = [{ skuCode: 'SKU1', unit: 'шт', quantityStep: 1 }];
  return state;
}

export function appliedPosting(state: AppState, command: Parameters<typeof prepareAcceptedChange>[1]) {
  const posted = prepareAcceptedChange(state, command).patch;
  const applied = prepareOrderRecalculation({ ...state, ...posted }).patch;
  return { patch: { ...posted, ...applied } };
}
