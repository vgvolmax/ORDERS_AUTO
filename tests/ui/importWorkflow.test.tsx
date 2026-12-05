import { IDBFactory } from 'fake-indexeddb';
import * as XLSX from 'xlsx';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadActiveWorkspace,
  loadWorkspace,
  loadWorkspaceFile,
  saveWorkspace,
} from '../../src/persistence/workspaces';
import { App } from '../../src/app/App';
import { StoreContext } from '../../src/app/appStore';
import { ImportPage } from '../../src/features/import/ImportPage';
import { createProposal } from '../../src/app/rebalanceActions';
import { appliedPosting, rebalanceAppState } from '../fixtures/rebalanceAppState';
import { stateFromWorkspace, workspaceFromState } from '../../src/app/workspaceSession';
import { derive } from '../../src/app/selectors';
import { baseState, renderWithStore } from './renderWithStore';
import {
  buildMinMaxFixture,
  buildSupplierFixture,
  buildWorkbook,
} from '../fixtures/workbookBuilders';

function asFile(buffer: ArrayBuffer, name: string, type: string): File {
  return new File([buffer], name, { type });
}

function deferredFile(buffer: ArrayBuffer, name: string, type: string) {
  let resolve!: (value: ArrayBuffer) => void;
  const promise = new Promise<ArrayBuffer>((done) => {
    resolve = done;
  });
  const file = asFile(buffer, name, type);
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: () => promise,
  });
  return { file, resolve: () => resolve(buffer) };
}

describe('import workflow', () => {
  beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
  it('shows file summaries and non-fatal validation issues before continuing', async () => {
    render(<App />);

    const inputs = await screen.findAllByLabelText(/выбрать файл/i);
    fireEvent.change(inputs[0]!, {
      target: {
        files: [
          asFile(
            buildMinMaxFixture(),
            'Min-Max.xlsx',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          ),
        ],
      },
    });
    fireEvent.change(inputs[1]!, {
      target: {
        files: [
          asFile(
            buildSupplierFixture('xls'),
            'Поставщики.xls',
            'application/vnd.ms-excel',
          ),
        ],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/2 SKU/i)).toBeInTheDocument();
      expect(screen.getByText(/2 поставщик/i)).toBeInTheDocument();
    });

    const saved = await loadActiveWorkspace();
    expect(saved!.data.rawImports.minMax?.name).toBe('Min-Max.xlsx');
    expect(saved!.data.rawImports.suppliers?.name).toBe('Поставщики.xls');
    expect(
      (await loadWorkspaceFile(saved!.data.rawImports.minMax!.fileId))!.bytes
        .byteLength,
    ).toBe(buildMinMaxFixture().byteLength);

    // Fixture contains MIN > MAX and a missing reference price; both are warnings,
    // therefore import remains usable but the user must see them before ordering.
    expect(screen.getByText(/MIN больше MAX/i)).toBeInTheDocument();
    expect(screen.getByText(/нет цены/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /перейти к потребности/i }),
    ).toBeEnabled();
  });

  it('lets a catalog viewer import MIN/MAX when AppBox permits editing sessions', async () => {
    const openReport = vi.fn(async () => {});
    const shared = {
      team: 'Закупки', editable: false, sessionEditable: true,
      catalogReadOnly: true, catalogRevision: 1, workspaceCatalog: true,
      sourceConnected: false, sourceUnavailable: false,
      setDraft: vi.fn(), changeCatalog: vi.fn(async () => {}), openReport,
    };
    const screenForRole = (sessionEditable: boolean) => (
      <StoreContext.Provider value={{
        state: baseState(), set: vi.fn(), shared: { ...shared, sessionEditable },
      }}>
        <ImportPage />
      </StoreContext.Provider>
    );
    const { rerender } = render(screenForRole(true));
    const input = screen.getByLabelText('Выбрать файл Отчёт MIN/MAX');
    fireEvent.change(input, {
      target: { files: [asFile(buildMinMaxFixture(), 'Min-Max.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')] },
    });
    await waitFor(() => expect(openReport).toHaveBeenCalledWith(
      expect.objectContaining({ minMaxFileName: 'Min-Max.xlsx' }),
    ));
    rerender(screenForRole(false));
    expect(screen.queryByLabelText('Выбрать файл Отчёт MIN/MAX')).not.toBeInTheDocument();
  });

  it('continues a saved import with both reports and no supplier assignments', async () => {
    const initial = baseState({
      page: 'import',
      workspaceRevision: 0,
      minMaxFileName: 'Min-Max.xlsx',
      supplierFileName: 'Поставщики.xls',
    });
    delete initial.supplierAssignments;
    await saveWorkspace(workspaceFromState(initial), -1);
    render(<App />);

    const next = await screen.findByRole('button', { name: 'Перейти к потребности' });
    expect(next).toBeEnabled();
    expect(screen.queryByText(/Осталось загрузить/)).not.toBeInTheDocument();
    fireEvent.click(next);

    await waitFor(async () => {
      const saved = await loadActiveWorkspace();
      expect(saved?.workspaceId).toBe(initial.workspaceId);
      expect(saved?.data).toMatchObject({
        page: 'all',
        minMaxFileName: 'Min-Max.xlsx',
        supplierFileName: 'Поставщики.xls',
        supplierAssignments: [{
          skuCode: 'SKU1',
          primary: 'ИП Баранов Роман Борисович',
          additional: [],
        }],
      });
    });
    expect(screen.getByRole('button', { name: /^Заказы$/ })).toBeEnabled();
  });

  it('keeps each report busy until its own read finishes', async () => {
    render(<App />);

    const min = deferredFile(
      buildMinMaxFixture(),
      'Min-Max.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const suppliers = deferredFile(
      buildSupplierFixture('xls'),
      'Поставщики.xls',
      'application/vnd.ms-excel',
    );
    const inputs = await screen.findAllByLabelText(/выбрать файл/i);

    fireEvent.change(inputs[0]!, { target: { files: [min.file] } });
    fireEvent.change(inputs[1]!, { target: { files: [suppliers.file] } });

    const minCard = screen
      .getByRole('heading', { name: 'Отчёт MIN/MAX' })
      .closest('section');
    const supplierCard = screen
      .getByRole('heading', { name: 'Отчёт поставщиков' })
      .closest('section');

    expect(minCard).toHaveAttribute('aria-busy', 'true');
    expect(supplierCard).toHaveAttribute('aria-busy', 'true');

    min.resolve();
    await waitFor(() => expect(minCard).toHaveAttribute('aria-busy', 'false'));
    expect(supplierCard).toHaveAttribute('aria-busy', 'true');
    expect(
      screen.getByRole('button', { name: /перейти к потребности/i }),
    ).toBeDisabled();

    suppliers.resolve();
    await waitFor(() =>
      expect(supplierCard).toHaveAttribute('aria-busy', 'false'),
    );
  });

  it('counts only residual demand when showing SKUs without a primary supplier', () => {
    const initial = rebalanceAppState();
    initial.supplierAssignments = [];
    initial.minMax!.branchStocks[0]!.stock = 110;
    initial.minMax!.branchStocks[1]!.stock = 60;
    const proposal = createProposal(initial);
    initial.rebalance.proposal = proposal;
    const { patch } = appliedPosting(initial, {
      kind: 'accept',
      ids: [proposal.transfers[0]!.sourceLineId],
      expectedRevision: 0,
    });
    renderWithStore(<ImportPage />, { ...initial, ...patch });
    expect(screen.getByText(/Без основного поставщика/)).toHaveTextContent(
      /Без основного поставщика\s*0/,
    );
  });
  it('keeps the active reports through an invalid weekly MIN/MAX and saves only a successful replacement', async () => {
    render(<App />);
    const inputs = await screen.findAllByLabelText(/выбрать файл/i);
    fireEvent.change(inputs[0]!, {
      target: {
        files: [asFile(buildMinMaxFixture(), 'original.xlsx', '')],
      },
    });
    fireEvent.change(inputs[1]!, {
      target: {
        files: [asFile(buildSupplierFixture(), 'supplier.xlsx', '')],
      },
    });
    const proceed = screen.getByRole('button', { name: /перейти к потребности/i });
    await waitFor(() => expect(proceed).toBeEnabled());
    const original = (await loadActiveWorkspace())!;
    const weeklyInput = screen.getByLabelText('Выбрать файл Отчёт MIN/MAX');
    const invalid = deferredFile(new ArrayBuffer(0), 'invalid.xlsx', '');
    fireEvent.change(weeklyInput, { target: { files: [invalid.file] } });

    expect(screen.getByText('original.xlsx')).toBeInTheDocument();
    expect(proceed).toBeDisabled();
    expect(await loadActiveWorkspace()).toEqual(original);
    await act(async () => invalid.resolve());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Продолжить со старым отчётом' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent('Активен: original.xlsx');
    expect(await loadActiveWorkspace()).toEqual(original);

    const update = XLSX.read(buildMinMaxFixture(), { type: 'array' });
    XLSX.utils.sheet_add_aoa(update.Sheets[update.SheetNames[0]!]!, [[4]], { origin: 'D4' });
    const updatedBytes = XLSX.write(update, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    fireEvent.change(weeklyInput, {
      target: { files: [asFile(updatedBytes, 'weekly.xlsx', '')] },
    });
    await screen.findByText('weekly.xlsx');
    const latest = (await loadActiveWorkspace())!;
    expect(latest.workspaceId).not.toBe(original.workspaceId);
    expect(latest.data.rawImports.suppliers).toEqual(original.data.rawImports.suppliers);
    expect(await loadWorkspace(original.workspaceId)).toEqual(original);
  });
});

it('keeps the same working week when the re-saved MIN/MAX has the same business values', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  render(<App />);
  const inputs = await screen.findAllByLabelText(/выбрать файл/i);
  const bytes = buildMinMaxFixture();
  fireEvent.change(inputs[0]!, { target: { files: [asFile(bytes, 'week.xlsx', '')] } });
  fireEvent.change(inputs[1]!, { target: { files: [asFile(buildSupplierFixture(), 'suppliers.xlsx', '')] } });
  const proceed = screen.getByRole('button', { name: /перейти к потребности/i });
  await waitFor(() => expect(proceed).toBeEnabled());
  const original = await loadActiveWorkspace();
  const workbook = XLSX.read(bytes, { type: 'array' });
  workbook.Props = { Author: 'Другой автор' };
  const resaved = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  expect(new Uint8Array(resaved)).not.toEqual(new Uint8Array(bytes));
  fireEvent.change(inputs[0]!, { target: { files: [asFile(resaved, 'переименованный.xlsx', '')] } });
  const duplicate = await screen.findByRole('dialog', { name: 'В файле тот же отчёт MIN/MAX' });
  expect(duplicate).toHaveTextContent('Выбранный файл: переименованный.xlsx');
  fireEvent.click(within(duplicate).getByRole('button', { name: 'Продолжить текущий сеанс' }));
  await waitFor(() => expect(proceed).toBeEnabled());
  expect(await loadActiveWorkspace()).toEqual(original);
});

it('reparses the same MIN/MAX after upgrading the identifier reader', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Код', 'Артикул', 'Номенклатура', 'Количество', 'Минимальный остаток', 'Максимальный остаток', 'Цена'],
    ['SKU1', 123, 'Товар', 0, null, null, 100],
    [null, null, 'Ленина', 0, 2, 10, null],
  ]);
  sheet.B2!.z = '000000';
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'TDSheet');
  const bytes = XLSX.write(book, { type: 'array', bookType: 'xlsx' });
  const first = render(<App />);
  const inputs = await screen.findAllByLabelText(/выбрать файл/i);
  fireEvent.change(inputs[0]!, { target: { files: [asFile(bytes, 'week.xlsx', '')] } });
  fireEvent.change(inputs[1]!, { target: { files: [asFile(buildSupplierFixture(), 'suppliers.xlsx', '')] } });
  await waitFor(() => expect(screen.getByRole('button', { name: /перейти к потребности/i })).toBeEnabled());
  first.unmount();
  const original = (await loadActiveWorkspace())!;
  await saveWorkspace({
    ...original, revision: original.revision + 1,
    data: {
      ...original.data,
      minMax: { ...original.data.minMax!, skus: [{ ...original.data.minMax!.skus[0]!, article: '123' }] },
      rawImports: { ...original.data.rawImports, minMax: { ...original.data.rawImports.minMax!, parserVersion: 1 } },
    },
  }, original.revision);
  render(<App />);
  fireEvent.change(await screen.findByLabelText('Выбрать файл Отчёт MIN/MAX'), {
    target: { files: [asFile(bytes, 'week.xlsx', '')] },
  });
  await waitFor(async () => {
    const current = (await loadActiveWorkspace())!;
    expect(current.data.minMax?.skus[0]?.article).toBe('000123');
    expect(current.workspaceId).not.toBe(original.workspaceId);
  });
});

it('reopens and repairs a legacy mixed-case MIN/MAX in the same working session', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('scrollTo', vi.fn());
  const bytes = buildWorkbook([
    ['Код', 'Артикул', 'Номенклатура', 'Количество', 'Минимальный остаток', 'Максимальный остаток', 'Цена'],
    ['SKU1', 'A', 'Товар 1', 0, null, null, 100],
    [null, null, 'Ленина', 0, 1, 5],
    [null, null, 'Ступино', 0, 1, 2],
    ['SKU2', 'B', 'Товар 2', 0, null, null, 100],
    [null, null, 'ЛЕНИНА', 0, 1, 10],
  ]);
  const supplier = 'ИП Баранов Роман Борисович';
  const leninaId = `Ленина\0${supplier}`;
  const upperId = `ЛЕНИНА\0${supplier}`;
  const stupinoId = `Ступино\0${supplier}`;
  const ref = { fileId: 'legacy-file', name: 'week.xlsx', type: '', size: bytes.byteLength, lastModified: 1 };
  const initial = baseState({
    workspaceRevision: 0,
    page: 'orders',
    minMaxFileName: ref.name,
    rawImports: { minMax: ref, suppliers: null },
    minMax: {
      skus: [
        { code: 'SKU1', article: 'A', name: 'Товар 1', reportedTotalStock: 0, referencePrice: 100 },
        { code: 'SKU2', article: 'B', name: 'Товар 2', reportedTotalStock: 0, referencePrice: 100 },
      ],
      branches: ['Ленина', 'Ступино'],
      branchStocks: [
        { skuCode: 'SKU1', branch: 'Ленина', stock: 0, min: 1, max: 5 },
        { skuCode: 'SKU1', branch: 'Ступино', stock: 0, min: 1, max: 2 },
        { skuCode: 'SKU2', branch: 'ЛЕНИНА', stock: 0, min: 1, max: 10 },
      ],
    },
    supplierAssignments: ['SKU1', 'SKU2'].map((skuCode) => ({ skuCode, primary: supplier, additional: [] })),
    edits: [{ skuCode: 'SKU2', branch: 'ЛЕНИНА', qty: 12 }],
    reviewedOrderIds: [leninaId, upperId, stupinoId],
    exportedOrderIds: [leninaId, upperId, stupinoId],
  });
  initial.rebalance.registry = initial.minMax!.branches.map((name) => ({ id: name, name, active: true, aliases: [] }));
  initial.exportedOrders = derive(initial).projection.orders;
  const original = workspaceFromState(initial);
  await saveWorkspace(original, -1, [{ ...ref, bytes }]);

  render(<App />);
  const table = await screen.findByRole('table');
  expect(within(table).queryAllByRole('columnheader', { name: /ленина/i })).toHaveLength(1);
  expect(within(table).getByRole('button', { name: /2 SKU · готов/i })).toHaveTextContent(/1\s700/);
  expect(within(table).getByRole('button', { name: /1 SKU · выгружен/i })).toHaveTextContent('200');
  expect(await loadActiveWorkspace()).toEqual(original);

  fireEvent.click(screen.getByRole('button', { name: /импорт/i }));
  const input = await screen.findByLabelText('Выбрать файл Отчёт MIN/MAX');
  fireEvent.change(input, { target: { files: [asFile(bytes, ref.name, '')] } });

  const repaired = await waitFor(async () => {
    const saved = (await loadActiveWorkspace())!;
    expect(saved.data.minMax?.branchStocks.map(({ branch }) => branch)).toEqual(['Ленина', 'Ступино', 'Ленина']);
    return saved;
  });
  expect(repaired).toMatchObject({
    workspaceId: original.workspaceId,
    snapshotId: original.snapshotId,
    revision: original.revision + 1,
    data: {
      rawImports: original.data.rawImports,
      supplierAssignments: original.data.supplierAssignments,
      edits: [{ skuCode: 'SKU2', branch: 'Ленина', qty: 12 }],
      reviewedOrderIds: [stupinoId],
      exportedOrderIds: [stupinoId],
      exportedOrders: original.data.exportedOrders,
      rebalance: original.data.rebalance,
    },
  });
  expect(derive(stateFromWorkspace(repaired)).projection.orders[0]?.lines.map(({ skuCode, orderQty }) =>
    [skuCode, orderQty])).toEqual([['SKU1', 5], ['SKU2', 12]]);
  fireEvent.change(input, { target: { files: [asFile(bytes, ref.name, '')] } });
  expect(await screen.findByText(/этот отчёт MIN\/MAX уже загружен/i)).toBeInTheDocument();
  expect(await loadActiveWorkspace()).toEqual(repaired);
});
