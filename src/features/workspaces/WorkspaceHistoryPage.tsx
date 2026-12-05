import { useEffect, useState } from 'react';
import { useStore } from '../../app/appStore';
import {
  listWorkspaces,
  loadWorkspace,
  loadWorkspaceFile,
} from '../../persistence/workspaces';
import type {
  StoredWorkspace,
  WorkspaceMetadata,
} from '../../domain/workspace';
import { Dialog } from '../../components/Dialog';
import { Alert, Button, SearchInput } from '../../components/ui';
import { VirtualTable } from '../../components/VirtualTable';
import { save } from '../../export/download';
export function WorkspaceHistoryPage({ onReconcile, hasInvoiceDraft = false }: {
  onReconcile?: (sourceId: string) => void;
  hasInvoiceDraft?: boolean;
} = {}) {
  const [query, setQuery] = useState('');
  const { state, set, restore } = useStore();
  const [rows, setRows] = useState<WorkspaceMetadata[]>([]),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [selected, setSelected] = useState<StoredWorkspace | null>(null);
  useEffect(() => {
    let cancelled = false;
    void listWorkspaces()
      .then((list) => {
        if (!cancelled) setRows(list.filter((row) => row.minMaxFileName || row.supplierFileName));
      })
      .catch(() => {
        if (!cancelled)
          setError('Не удалось прочитать историю. Повторно откройте раздел.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [state.workspaceId]);
  async function choose(id: string) {
    setBusy(true);
    setError('');
    try {
      const w = await loadWorkspace(id);
      if (!w) throw new Error('Сеанс не найден');
      setSelected(w);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось открыть сеанс');
    } finally {
      setBusy(false);
    }
  }
  async function original(id: string, kind: 'minMax' | 'suppliers') {
    setBusy(true);
    setError('');
    try {
      const w = await loadWorkspace(id),
        ref = w?.data.rawImports[kind];
      if (!ref) throw new Error('Исходный файл в этом сеансе отсутствует');
      const file = await loadWorkspaceFile(ref.fileId);
      if (!file) throw new Error('Не удалось прочитать исходный файл');
      save(new Blob([file.bytes], { type: file.type }), file.name);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Не удалось выгрузить исходный файл',
      );
    } finally {
      setBusy(false);
    }
  }
  const originals = new Map<string, string>();
  for (const row of [...rows].reverse()) {
    if (!originals.has(row.snapshotId)) originals.set(row.snapshotId, row.workspaceId);
  }
  const normalizedQuery = query.trim().toLocaleLowerCase('ru-RU');
  const visibleRows = rows.filter((row) => [
    row.minMaxFileName, row.supplierFileName, new Date(row.updatedAt).toLocaleDateString('ru-RU'),
  ].some((value) => value?.toLocaleLowerCase('ru-RU').includes(normalizedQuery)))
    .sort((left, right) => Number(right.workspaceId === state.workspaceId) - Number(left.workspaceId === state.workspaceId));
  return (
    <main>
      <header>
        <p className="eyebrow">Сохранённая работа</p>
        <h1>История сеансов</h1>
        <p>
          Новый отчёт MIN/MAX открывает отдельный рабочий сеанс. Старые данные и решения
          сохраняются на этом компьютере. Восстановление открывает копию
          сохранённого сеанса.
        </p>
      </header>
      {rows.length > 0 && <label className="filter-search">Поиск по файлу или дате
        <SearchInput value={query} onValueChange={setQuery} />
      </label>}
      {error && <Alert tone="danger">{error}</Alert>}
      {loading ? (
        <p role="status">Загрузка истории…</p>
      ) : rows.length === 0 ? (
        <p>Сохранённых сеансов пока нет. <Button className="secondary" onClick={() => set({ page: 'import' })}>
          К импорту отчётов
        </Button></p>
      ) : (
        <VirtualTable
          rows={visibleRows}
          emptyMessage="По заданному поиску сеансы не найдены."
          getRowKey={(w) => w.workspaceId}
          columns={[
            {
              key: 'date',
              header: 'Последнее обновление',
              width: '220px',
              render: (w) =>
                new Date(w.updatedAt).toLocaleString('ru-RU', {
                  timeZoneName: 'short',
                }),
            },
            {
              key: 'files',
              header: 'Исходные отчёты',
              width: 'minmax(260px, 1fr)',
              render: (w) => (
                <>
                  {w.minMaxFileName ?? 'Без MIN/MAX'}
                  <br />
                  {w.supplierFileName ?? 'Без отчёта поставщиков'}
                </>
              ),
            },
            {
              key: 'status',
              header: 'Сеанс',
              width: '130px',
              render: (w) => {
                const status = w.workspaceId === state.workspaceId ? 'Текущий' : 'Сохранённый';
                return originals.get(w.snapshotId) === w.workspaceId ? status : status + ' · копия';
              },
            },
            {
              key: 'actions',
              header: 'Действия',
              width: '390px',
              render: (w) => (
                <div className="history-actions">
                  {onReconcile && w.minMaxFileName && <Button className="secondary" disabled={busy}
                    onClick={() => onReconcile(w.workspaceId)}>Сверить счета</Button>}
                  <Button
                    className="secondary"
                    disabled={
                      busy || w.workspaceId === state.workspaceId || !restore
                    }
                    onClick={() => choose(w.workspaceId)}
                  >
                    Восстановить
                  </Button>
                  <button
                    className="link"
                    disabled={busy || !w.minMaxFileName}
                    onClick={() => original(w.workspaceId, 'minMax')}
                  >
                    MIN/MAX
                  </button>
                  <button
                    className="link"
                    disabled={busy || !w.supplierFileName}
                    onClick={() => original(w.workspaceId, 'suppliers')}
                  >
                    Поставщики
                  </button>
                </div>
              ),
            },
          ]}
        />
      )}
      {selected && (
        <Dialog
          title="Восстановить сохранённый сеанс?"
          onClose={() => {
            if (!busy) setSelected(null);
          }}
          actions={
            <>
              <Button
                className="secondary"
                disabled={busy}
                onClick={() => setSelected(null)}
              >
                Отмена
              </Button>
              <Button
                disabled={busy || !restore}
                onClick={async () => {
                  if (!restore || busy) return;
                  setBusy(true);
                  try {
                    await restore(selected);
                    setSelected(null);
                  } catch {
                    setError(
                      'Восстановление не сохранено. Текущий сеанс не изменён. Повторите действие.',
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? 'Сохранение…' : 'Восстановить копию'}
              </Button>
            </>
          }
        >
          <p>
            {selected.data.minMaxFileName} · {selected.data.supplierFileName}
          </p>
          <ul>
            <li><strong>Скопируется.</strong> Принятых перемещений: {selected.data.rebalance.accepted.length}.
            Ручных количеств: {selected.data.edits.length}. Реквизиты принятых перемещений сохранятся.</li>
            <li><strong>Обновится.</strong> Заказы сформируются по актуальному справочнику и ценам MIN/MAX выбранного снимка.</li>
            <li><strong>Останется в истории.</strong> Текущий сеанс будет доступен для восстановления.</li>
          </ul>
          {hasInvoiceDraft && <Alert tone="warning">
            При восстановлении пропадёт несохранённый черновик сверки, включая добавленные счета и ручные правки.
          </Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
        </Dialog>
      )}
    </main>
  );
}
