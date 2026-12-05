import { applySharedCatalog, parseSharedCatalogShape, type SharedSupplierCatalog } from '../domain/sharedSupplierCatalog';
import type { CatalogProduct } from '../domain/supplierCatalog';
import type { SupplierAssignment } from '../domain/supplierAssignments';
import {
  beginAddressedEdit, isAddressedRecord, payloadHeaderId,
  type PayloadSnapshot, type WorkingDocumentStore, type WorkingRecord,
} from './documentValue';

export type CatalogPayload = SharedSupplierCatalog & {
  assignmentPhase?: string;
  supersededAssignmentWrites?: Record<string, string>;
};
export type AssignmentEdit = {
  assignment: SupplierAssignment | undefined;
  suppliers: string[];
  save(command: import('../domain/supplierAssignments').SupplierAssignmentCommand): Promise<void>;
  cancel(): Promise<unknown>;
};
type AssignmentCell = {
  skuCode: string;
  phase: string | null;
  writeId?: string;
  assignment?: SupplierAssignment;
  product?: CatalogProduct;
};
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

export function assignmentPublication(
  snapshot: PayloadSnapshot<CatalogPayload>, assignments: readonly SupplierAssignment[], skuCodes?: readonly string[],
): Pick<CatalogPayload, 'assignmentPhase' | 'supersededAssignmentWrites'> {
  if (!snapshot.value) return {};
  if (!skuCodes) return { assignmentPhase: crypto.randomUUID() };
  // Keep the phase for saves already in flight on other SKUs. Identify superseded
  // writes by their saved payloads because an AppBox copy assigns new field revisions.
  const assignmentPhase = snapshot.value.assignmentPhase ?? legacyAssignmentPhase;
  const targets = new Set(skuCodes);
  const published = new Map(assignments.map(assignment => [assignment.skuCode, assignment]));
  const superseded = new Map<string, string>();
  for (const row of snapshot.records) {
    if (!isAddressedRecord(row.id)) continue;
    const cell = JSON.parse(row.values.payload) as AssignmentCell;
    if (cell.phase !== assignmentPhase) continue;
    const writeId = cell.writeId ?? row.values.payload;
    const next = published.get(cell.skuCode);
    const overwritten = targets.has(cell.skuCode) && (cell.assignment?.primary !== next?.primary ||
      JSON.stringify(cell.assignment?.additional) !== JSON.stringify(next?.additional));
    if (overwritten || snapshot.value.supersededAssignmentWrites?.[row.id] === writeId)
      superseded.set(row.id, writeId);
  }
  return { assignmentPhase, ...(superseded.size && { supersededAssignmentWrites: Object.fromEntries(superseded) }) };
}

function activeAssignment(row: WorkingRecord, value: CatalogPayload | null): AssignmentCell | undefined {
  if (!isAddressedRecord(row.id)) return;
  const cell = JSON.parse(row.values.payload) as AssignmentCell;
  if (cell.phase !== (value?.assignmentPhase ?? legacyAssignmentPhase) ||
      value?.supersededAssignmentWrites?.[row.id] === (cell.writeId ?? row.values.payload)) return;
  return cell;
}

export function catalogWithAssignments(snapshot: PayloadSnapshot<CatalogPayload>) {
  const value = snapshot.value;
  if (!value) return null;
  const products = new Map(value.products.map(product => [product.code, product]));
  const assignments = new Map(value.assignments.map(assignment => [assignment.skuCode, assignment]));
  for (const row of snapshot.records) {
    const cell = activeAssignment(row, value);
    if (!cell) continue;
    if (cell.product && !products.has(cell.skuCode)) products.set(cell.skuCode, cell.product);
    if (cell.assignment) assignments.set(cell.skuCode, cell.assignment);
    else assignments.delete(cell.skuCode);
  }
  return applySharedCatalog(null, parseSharedCatalogShape({
    ...value, products: [...products.values()], assignments: [...assignments.values()],
  }));
}

export function catalogPayloadRevision(snapshot: PayloadSnapshot<CatalogPayload>): number | null {
  let revision: number | null = null;
  for (const row of snapshot.records) {
    if (row.id === payloadHeaderId || activeAssignment(row, snapshot.value))
      revision = Math.max(revision ?? 0, row.fieldRevisions.payload ?? row.revision);
  }
  return revision;
}

export function assignmentPayload(skuCode: string, phase: string, assignment: SupplierAssignment | undefined, product: CatalogProduct) {
  return JSON.stringify({ skuCode, phase, writeId: crypto.randomUUID(), assignment, product });
}
