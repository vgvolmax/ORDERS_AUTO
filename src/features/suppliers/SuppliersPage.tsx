import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../app/appStore';
import { useDerivedState } from '../../app/useDerivedState';
import { usePreference } from '../../app/usePreference';
import { PurchasingDataAlert } from '../../components/PurchasingDataAlert';
import type { AssignmentEdit } from '../../appbox/editableCatalog';
import { documentErrorCode } from '../../appbox/documentValue';
import { Alert, Button, EmptyState } from '../../components/ui';
import type { CatalogBase } from '../../domain/catalogChange';
import {
  applySupplierAssignmentChange,
  type SupplierAssignment,
  type SupplierAssignmentCommand,
} from '../../domain/supplierAssignments';
import { SUPPLIER_POOL } from '../../domain/supplierPool';
import { currentCatalogLink } from '../../appbox/supplierCatalogBridge';
import { SharedCatalogPanel } from './SharedCatalogPanel';
import { changeCatalogAssignment } from '../../domain/supplierCatalog';
import { CatalogProductDialog } from './CatalogProductDialog';
import { BulkSupplierDialog, ProductSupplierDialog } from './SupplierAssignmentDialogs';
import {
  SupplierProducts,
  defaultProductFilters,
  type ProductFilters,
  type SupplierRole,
} from './SupplierProducts';
import { SupplierRoster } from './SupplierRoster';
import './SuppliersPage.css';

type AssignmentDialog = { skuCode: string } | { skuCodes: string[]; visibleCodes: string[] };
interface SupplierSelection {
  snapshotId: string;
  skuCodes: string[];
}

export function SuppliersPage() {
  const { state, shared } = useStore();
  const catalogOnly = shared?.catalogRevision != null && !state.minMax;
  return (
    <main className="suppliers-page compact-workspace">
      <header>
        <p className="eyebrow">Закупка</p>
        <h1>Поставщики</h1>
        {!catalogOnly && <p>Постоянный справочник товаров и поставщиков. Назначения сохраняются независимо от рабочих сеансов.</p>}
      </header>
      <SharedCatalogPanel compact />
      {!state.catalog && state.supplierAssignments === undefined ? (
        !shared && <EmptyState>Загрузите отчёты, чтобы открыть каталог и связи поставщиков.</EmptyState>
      ) : (
        <SupplierWorkspace key={state.workspaceId} assignments={state.catalog?.assignments ?? state.supplierAssignments ?? []} />
      )}
    </main>
  );
}

function SupplierWorkspace({
  assignments,
}: {
  assignments: SupplierAssignment[];
}) {
  const { state, set, commit, shared } = useStore();
  const ownsCatalog = shared?.catalogRevision != null;
  const hasMinMax = state.minMax !== null;
  const catalogOnly = ownsCatalog && !hasMinMax;
  const readOnly = shared?.catalogReadOnly ?? (currentCatalogLink()?.document?.canEdit === false);
  const derived = useDerivedState(state);
  const [view, setView] = useState<'products' | 'inactive' | 'suppliers'>('products');
  const [filters, setFilters] = usePreference<ProductFilters>(
    'suppliers:productFilters',
    defaultProductFilters,
  );
  const [inactiveFilters, setInactiveFilters] = usePreference<ProductFilters>(
    'suppliers:inactiveProductFilters',
    defaultProductFilters,
  );
  const [selection, setSelection] = usePreference<SupplierSelection | null>(
    'suppliers:selectedCodes',
    null,
  );
  const [dialog, setDialog] = useState<AssignmentDialog | null>(null);
  const [newProductBase, setNewProductBase] = useState<CatalogBase | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const assignmentEdit = useRef<AssignmentEdit | undefined>(undefined);
  const opening = useRef(false);
  const mounted = useRef(true);
  const [openingAssignment, setOpeningAssignment] = useState(false);
  const [assignmentNotice, setAssignmentNotice] = useState('');
  const [assignmentLost, setAssignmentLost] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void assignmentEdit.current?.cancel().catch(() => undefined);
    };
  }, []);
  const productTab = useRef<HTMLButtonElement>(null);
  const products = useMemo(() => {
    const saved = state.catalog?.products;
    if (!shared?.workspaceCatalog || !saved || !state.minMax) return saved ?? state.minMax?.skus;
    const known = new Set(saved.map(({ code }) => code));
    return [...saved, ...state.minMax.skus.filter(({ code }) => !known.has(code))];
  }, [state.catalog, state.minMax, shared?.workspaceCatalog]);
  const suppliers = state.catalog?.suppliers ?? SUPPLIER_POOL;
  const currentCodes = useMemo(() => new Set(state.minMax?.skus.map((sku) => sku.code)), [state.minMax]);
  const inactiveCount = useMemo(
    () => products?.filter((sku) => !currentCodes.has(sku.code)).length ?? 0,
    [products, currentCodes],
  );
  const productsByCode = useMemo(
    () => new Map(products?.map((sku) => [sku.code, sku])),
    [products],
  );
  const assignmentsByCode = useMemo(
    () => new Map(assignments.map((assignment) => [assignment.skuCode, assignment])),
    [assignments],
  );
  const selectedCodes = useMemo(
    () => selection?.snapshotId === state.snapshotId
      ? selection.skuCodes.filter((skuCode) => productsByCode.has(skuCode) && (catalogOnly || currentCodes.has(skuCode)))
      : [],
    [productsByCode, currentCodes, catalogOnly, selection, state.snapshotId],
  );
  const demandCodes = useMemo(
    () => new Set(derived.purchaseDemand.filter((line) => line.purchaseQty > 0).map((line) => line.skuCode)),
    [derived.purchaseDemand],
  );
  const product = dialog && 'skuCode' in dialog ? productsByCode.get(dialog.skuCode) : undefined;

  function select(skuCodes: string[]) {
    setSelection({ snapshotId: state.snapshotId, skuCodes });
  }

  async function openDialog(next: AssignmentDialog) {
    if (opening.current) return;
    setError('');
    setAssignmentLost(false);
    setAssignmentNotice('');
    if ('skuCode' in next && shared?.beginAssignment && !readOnly) {
      opening.current = true;
      setOpeningAssignment(true);
      try {
        const edit = await shared.beginAssignment(next.skuCode, error => {
          if (!mounted.current) return;
          setAssignmentLost(true);
          setError(error.message);
        });
        if (!mounted.current) {
          await edit.cancel().catch(() => undefined);
          return;
        }
        assignmentEdit.current = edit;
      } catch (reason) {
        if (mounted.current) setAssignmentNotice(documentErrorCode(reason) === 'FIELD_BUSY'
          ? 'Связи этого товара уже редактируются.'
          : reason instanceof Error ? reason.message : 'Не удалось открыть связи товара.');
        return;
      } finally {
        opening.current = false;
        if (mounted.current) setOpeningAssignment(false);
      }
    }
    setDialog(next);
  }

  function closeDialog() {
    if (savingRef.current) return;
    void assignmentEdit.current?.cancel().catch(() => undefined);
    assignmentEdit.current = undefined;
    setDialog(null);
  }

  async function save(command: SupplierAssignmentCommand, success: string) {
    if (savingRef.current || assignmentLost) return false;
    if (readOnly) {
      setError('Общий документ доступен только для чтения. Изменение связей запрещено.');
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const edit = assignmentEdit.current;
      if (edit) {
        await edit.save(command);
        assignmentEdit.current = undefined;
        setDialog(null);
        set({ toast: success });
        return true;
      }
      if (shared && ownsCatalog) {
        await shared.changeCatalog({ kind: 'assign', command }, success);
        return true;
      }
      const codes = 'skuCodes' in command ? command.skuCodes : [command.skuCode];
      const patch = (current: typeof state) => {
        if (
          (!current.catalog && !current.supplierAssignments) ||
          current.workspaceId !== state.workspaceId ||
          current.snapshotId !== state.snapshotId
        ) {
          throw new Error('The current catalog has changed');
        }
        if (
          command.kind === 'set-primary' &&
          (current.catalog?.assignments ?? current.supplierAssignments) !== assignments
        ) {
          const affected = new Set(codes);
          const currentPrimaries = new Map((current.catalog?.assignments ?? current.supplierAssignments ?? [])
            .filter((assignment) => affected.has(assignment.skuCode))
            .map((assignment) => [assignment.skuCode, assignment.primary]));
          if (codes.some((code) => (
            (assignmentsByCode.get(code)?.primary ?? null) !== (currentPrimaries.get(code) ?? null)
          ))) {
            throw new Error('The primary supplier has changed');
          }
        }
        return {
          ...(current.catalog
            ? { catalog: changeCatalogAssignment(current.catalog, command) }
            : { supplierAssignments: applySupplierAssignmentChange(current.supplierAssignments ?? [], command) }),
          toast: success,
        };
      };
      if (commit) await commit(patch);
      else set(patch(state));
      return true;
    } catch (error) {
      if (['LEASE_LOST', 'RECORD_CHANGED'].includes(String(documentErrorCode(error)))) setAssignmentLost(true);
      setError(shared && error instanceof Error ? error.message : 'Не удалось сохранить связи поставщиков. Повторите действие.');
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function showProducts(supplier: string, role: SupplierRole) {
    setFilters({ ...defaultProductFilters, supplier, role });
    setInactiveFilters({ ...defaultProductFilters, supplier, role });
    setView('products');
    productTab.current?.focus({ preventScroll: true });
  }

  return (
    <>
      {openingAssignment && <small role="status">Открываем связи товара…</small>}
      {assignmentNotice && <Alert tone="warning">{assignmentNotice}</Alert>}
      {!catalogOnly && <PurchasingDataAlert issues={derived.projection.dataIssues} />}
      <div className="workspace-tabs supplier-views" role="group" aria-label="Представления поставщиков">
        <button ref={productTab} aria-pressed={view === 'products'} onClick={() => setView('products')}>
          Товары · {catalogOnly ? products?.length ?? 0 : hasMinMax ? currentCodes.size : '—'}
        </button>
        <button aria-pressed={view === 'inactive'} onClick={() => setView('inactive')}>
          Неактивные · {hasMinMax ? inactiveCount : '—'}
        </button>
        <button aria-pressed={view === 'suppliers'} onClick={() => setView('suppliers')}>
          По поставщикам
        </button>
      </div>
      <div className="supplier-view-panels">
        {ownsCatalog && !readOnly && view === 'products' && (
          <Button className="secondary" onClick={() => setNewProductBase({ catalog: state.catalog, catalogRevision: shared.catalogRevision })}>
            Добавить товар
          </Button>
        )}
        <SupplierProducts
          active={view !== 'suppliers'}
          mode={view === 'inactive' ? 'inactive' : catalogOnly ? 'catalog' : 'current'}
          hasMinMax={hasMinMax}
          {...(shared && { catalogReadOnly: shared.catalogReadOnly })}
          products={products ?? []}
          currentCodes={currentCodes}
          suppliers={suppliers}
          assignmentsByCode={assignmentsByCode}
          demandCodes={demandCodes}
          filters={view === 'inactive' ? inactiveFilters : filters}
          onFiltersChange={view === 'inactive' ? setInactiveFilters : setFilters}
          selectedCodes={selectedCodes}
          onSelect={select}
          onOpenProduct={(skuCode) => void openDialog({ skuCode })}
          onOpenBulk={(visibleCodes) => void openDialog({ skuCodes: selectedCodes, visibleCodes })}
        />
        {view === 'suppliers' && (
          <>
            {!catalogOnly && <p className="muted">Количество связей — по всему справочнику, суммы закупки — по MIN/MAX выбранного сеанса. Неактивные товары доступны в отдельной вкладке.</p>}
            <SupplierRoster
              catalogMode={catalogOnly}
              catalogAssignments={assignmentsByCode}
              productsByCode={productsByCode}
              orders={derived.projection.orders}
              suppliers={suppliers}
              onShowProducts={showProducts}
            />
          </>
        )}
      </div>
      {newProductBase && shared && (
        <CatalogProductDialog
          onSave={(product) => shared.changeCatalog(
            { kind: 'save-product', product, isNew: true },
            'Товар добавлен.', newProductBase,
          )}
          onClose={() => setNewProductBase(null)}
        />
      )}
      {product && (
        <ProductSupplierDialog
          product={product}
          assignment={assignmentEdit.current ? assignmentEdit.current.assignment : assignmentsByCode.get(product.code)}
          saving={saving}
          suppliers={assignmentEdit.current?.suppliers ?? suppliers}
          error={error}
          readOnly={assignmentLost}
          onDismissError={() => setError('')}
          onSave={save}
          onClose={closeDialog}
        />
      )}
      {dialog && 'skuCodes' in dialog && (
        <BulkSupplierDialog
          skuCodes={dialog.skuCodes}
          visibleCodes={dialog.visibleCodes}
          assignmentsByCode={assignmentsByCode}
          suppliers={suppliers}
          saving={saving}
          error={error}
          onSave={async (command, success) => {
            const saved = await save(command, success);
            if (saved) {
              if (command.kind === 'set-primary') {
                const changed = new Set(command.skuCodes);
                select(selectedCodes.filter((code) => !changed.has(code)));
              }
              closeDialog();
            }
            return saved;
          }}
          onClose={closeDialog}
        />
      )}
    </>
  );
}
