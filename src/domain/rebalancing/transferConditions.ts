import { getTransferAmountFilter } from './transferAmounts';
import type { RebalanceConfig } from './types';

export type TransferConditionChange =
  | { field: 'recipientTrigger'; value: RebalanceConfig['recipientTrigger'] }
  | { field: 'receiverPct'; value: number }
  | { field: 'transferMinimumEnabled'; value: boolean }
  | { field: 'stockExceptionEnabled'; value: boolean }
  | { field: 'stockExceptionMultiplier'; value: 2 | 3 };

export function isTransferConditionChange(change: TransferConditionChange) {
  switch (change.field) {
    case 'recipientTrigger': return change.value === 'BELOW_MIN' || change.value === 'BELOW_MAX';
    case 'receiverPct': return Number.isFinite(change.value) && change.value >= 0 && change.value <= 100;
    case 'transferMinimumEnabled':
    case 'stockExceptionEnabled': return typeof change.value === 'boolean';
    case 'stockExceptionMultiplier': return change.value === 2 || change.value === 3;
    default: return false;
  }
}

export function applyTransferCondition(config: RebalanceConfig, change: TransferConditionChange): RebalanceConfig {
  switch (change.field) {
    case 'recipientTrigger':
    case 'receiverPct':
      return { ...config, [change.field]: change.value };
    case 'transferMinimumEnabled':
      return { ...config, transferAmountFilter: { ...getTransferAmountFilter(config), enabled: change.value } };
    case 'stockExceptionEnabled':
      return { ...config, stockAmountException: { multiplier: config.stockAmountException?.multiplier ?? 2, enabled: change.value } };
    case 'stockExceptionMultiplier':
      return { ...config, stockAmountException: { enabled: config.stockAmountException?.enabled ?? false, multiplier: change.value } };
  }
}
