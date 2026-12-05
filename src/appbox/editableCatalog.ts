import { applySharedCatalog, parseSharedCatalog, type SharedSupplierCatalog } from '../domain/sharedSupplierCatalog';
import type { CatalogProduct } from '../domain/supplierCatalog';
import type { SupplierAssignment } from '../domain/supplierAssignments';
import {
  beginAddressedEdit, isAddressedRecord, payloadHeaderId,
  type PayloadSnapshot, type WorkingDocumentStore, type WorkingRecord,
} from './documentValue';

export type CatalogPayload = SharedSupplierCatalog & { assignmentPhase?: string };
export type AssignmentEdit = {
  assignment: SupplierAssignment | undefined;
  suppliers: string[];
  save(command: import('../domain/supplierAssignments').SupplierAssignmentCommand): Promise<void>;
  cancel(): Promise<unknown>;
};
type AssignmentCell = { skuCode: string; phase: string | null; assignment?: SupplierAssignment; product?: CatalogProduct };
export const legacyAssignmentPhase = 'initial';

export function beginAssignmentEdit(store: WorkingDocumentStore, skuCode: string, onLost: (error: Error) => void) {
  return beginAddressedEdit(store, 'catalog', JSON.stringify(['assignment', skuCode]),
    JSON.stringify({ skuCode, phase: null } satisfies AssignmentCell),
    row => (JSON.parse(row.values.payload) as AssignmentCell).skuCode === skuCode, onLost);
}

export function hasBusyAssignment(records: readonly WorkingRecord[], busyRecordIds: ReadonlySet<string>, skuCodes: readonly string[]) {
  if (!busyRecordIds.size) return false;
  const targets = new Set(skuCodes);
  return records.some(row => busyRecordIds.has(row.id) && targets.has((JSON.parse(row.values.payload) as AssignmentCell).skuCode));
}

export function catalogWithAssignments(snapshot: PayloadSnapshot<CatalogPayload>) {
  const value = snapshot.value;
  if (!value) return null;
  const phase = value.assignmentPhase ?? legacyAssignmentPhase;
  const products = new Map(value.products.map(product => [product.code, product]));
  const assignments = new Map(value.assignments.map(assignment => [assignment.skuCode, assignment]));
  for (const row of snapshot.records) {
    if (!isAddressedRecord(row.id)) continue;
    const cell = JSON.parse(row.values.payload) as AssignmentCell;
    if (cell.phase !== phase) continue;
    if (cell.product && !products.has(cell.skuCode)) products.set(cell.skuCode, cell.product);
    if (cell.assignment) assignments.set(cell.skuCode, cell.assignment);
    else assignments.delete(cell.skuCode);
  }
  return applySharedCatalog(null, parseSharedCatalog({ ...value, products: [...products.values()], assignments: [...assignments.values()] }));
}

export function catalogPayloadRevision(snapshot: PayloadSnapshot<CatalogPayload>): number | null {
  let revision: number | null = null;
  for (const row of snapshot.records) {
    if (row.id === payloadHeaderId || (isAddressedRecord(row.id) &&
      (JSON.parse(row.values.payload) as AssignmentCell).phase === (snapshot.value?.assignmentPhase ?? legacyAssignmentPhase)))
      revision = Math.max(revision ?? 0, row.fieldRevisions.payload ?? row.revision);
  }
  return revision;
}

export function assignmentPayload(skuCode: string, phase: string, assignment: SupplierAssignment | undefined, product: CatalogProduct) {
  return JSON.stringify({ skuCode, phase, assignment, product });
}
