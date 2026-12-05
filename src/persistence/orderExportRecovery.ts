import { openDB, type DBSchema } from 'idb';
import type { Order } from '../domain/types';

export type OrderExportRecord = {
  orders: Order[];
  allowBelowThreshold: boolean;
  time: string;
  previousExports: ReadonlyMap<string, string | undefined>;
};

interface ExportRecoverySchema extends DBSchema {
  receipts: { key: string; value: OrderExportRecord };
}

const tabTokenKey = 'orders-auto:order-export-recovery';

function recoveryKey(scope: string, create: boolean): string | null {
  let token = sessionStorage.getItem(tabTokenKey);
  if (!token && create) {
    token = crypto.randomUUID();
    sessionStorage.setItem(tabTokenKey, token);
  }
  return token && JSON.stringify([token, scope]);
}

function openRecovery() {
  return openDB<ExportRecoverySchema>('orders-auto-export-recovery', 1, {
    upgrade(db) { db.createObjectStore('receipts'); },
  });
}

export async function loadOrderExportRecovery(scope: string): Promise<OrderExportRecord | undefined> {
  const key = recoveryKey(scope, false);
  if (!key) return undefined;
  const db = await openRecovery();
  try {
    return await db.get('receipts', key);
  } finally {
    db.close();
  }
}

export async function saveOrderExportRecovery(scope: string, record: OrderExportRecord | null): Promise<void> {
  const key = recoveryKey(scope, record !== null);
  if (!key) return;
  const db = await openRecovery();
  try {
    if (record) await db.put('receipts', record, key);
    else await db.delete('receipts', key);
  } finally {
    db.close();
  }
}
