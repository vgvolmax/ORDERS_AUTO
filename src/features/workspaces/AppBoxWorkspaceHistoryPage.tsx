import { useEffect, useRef, useState } from 'react';
import type { DocSummary, WorkingSession } from '../../appbox/documentValue';
import type { OrdersDocument } from '../../appbox/ordersDocument';
import { Alert, Button, SearchInput } from '../../components/ui';
import { VirtualTable } from '../../components/VirtualTable';

type SessionList =
  | { kind: 'loading' | 'unavailable' | 'error' }
  | { kind: 'ready'; sessions: WorkingSession[]; stale?: boolean };

const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

export function AppBoxWorkspaceHistoryPage({ connection, document: currentDocument, saving, onDownloadReport }: {
  connection: OrdersDocument;
  document: DocSummary;
  saving: boolean;
  onDownloadReport?: (() => Promise<void>) | undefined;
}) {
  const [result, setResult] = useState<SessionList>({ kind: 'loading' });
  const refreshList = useRef<(() => void) | null>(null);
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState(false);
  const workspaceId = currentDocument.workspace?.id;

  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let supported = true;
    async function load() {
      if (loading || !supported || signal.aborted) return;
      loading = true;
      try {
        const sessions = await connection.listSessions(signal);
        if (signal.aborted) return;
        supported = sessions !== null;
        setResult(sessions
          ? { kind: 'ready', sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)) }
          : { kind: 'unavailable' });
      } catch (error) {
        if (signal.aborted) return;
        const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
        const temporary = typeof status !== 'number' || status === 0 || status === 408 || status === 429 || status >= 500;
        setResult(previous => temporary && previous.kind === 'ready'
          ? { ...previous, stale: true } : { kind: 'error' });
      } finally {
        loading = false;
      }
    }
    const refreshWhenVisible = () => {
      if (!document.hidden) void load();
    };
    refreshList.current = load;
    void load();
    const timer = window.setInterval(refreshWhenVisible, 5000);
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      controller.abort();
      refreshList.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [connection, workspaceId]);

  function refresh() {
    setOpenError(false);
    refreshList.current?.();
  }

  async function open(id: string) {
    if (id === currentDocument.id || saving || opening) return;
    setOpening(id);
    setOpenError(false);
    try {
      await connection.openSession(id);
    } catch {
      setOpenError(true);
    } finally {
      setOpening(null);
    }
  }

  const sessions = result.kind === 'ready' ? result.sessions : [];
  const prefixes = new Set<string>();
  const collisions = new Set<string>();
  for (const { id } of sessions) {
    const prefix = id.slice(0, 8);
    if (prefixes.has(prefix)) collisions.add(prefix);
    prefixes.add(prefix);
  }
  const sessionNumber = (id: string) => {
    const prefix = id.slice(0, 8);
    return (collisions.has(prefix) ? id : prefix).toUpperCase();
  };
  const normalized = query.trim().toLocaleLowerCase('ru-RU');
  const numberQuery = normalized.replace(/^№\s*/, '').toUpperCase();
  const visible = sessions.filter(({ id, title, updatedAt }) =>
    title.toLocaleLowerCase('ru-RU').includes(normalized) || dateFormat.format(updatedAt).includes(normalized) || sessionNumber(id).includes(numberQuery),
  );

  return (
    <main>
      <header>
        <h1>История сеансов</h1>
        {currentDocument.workspace && <p>Общие сеансы пространства «{currentDocument.workspace.name}»</p>}
      </header>
      {onDownloadReport && (
        <Button className="secondary" onClick={() => void onDownloadReport()}>Скачать исходный MIN/MAX</Button>
      )}
      {!currentDocument.workspace ? (
        <p>Список общих сеансов доступен из командного документа Буста.</p>
      ) : result.kind === 'unavailable' ? (
        <p>Для просмотра и открытия общих сеансов здесь требуется обновление AppBox. Сеансы доступны в «Моих документах».</p>
      ) : result.kind === 'loading' ? (
        <p role="status">Загрузка сеансов…</p>
      ) : (
        <>
          <div className="filters compact-filters">
            {sessions.length > 0 && (
              <label className="filter-search">Поиск по названию, номеру или дате
                <SearchInput value={query} onValueChange={setQuery} />
              </label>
            )}
            <Button className="secondary" onClick={refresh} disabled={opening !== null}>
              {result.kind === 'error' ? 'Повторить загрузку' : 'Обновить список'}
            </Button>
          </div>
          {result.kind === 'ready' && result.stale && (
            <Alert tone="warning">Не удалось обновить список. Показаны последние загруженные сеансы.</Alert>
          )}
          {openError && <Alert tone="danger">Не удалось открыть сеанс. Попробуйте ещё раз.</Alert>}
          {result.kind === 'error' ? (
            <Alert tone="danger">Не удалось загрузить список сеансов.</Alert>
          ) : sessions.length === 0 ? (
            <p>Сохранённых сеансов пока нет.</p>
          ) : (
            <VirtualTable
              rows={visible}
              getRowKey={({ id }) => id}
              emptyMessage="По заданному поиску сеансы не найдены."
              columns={[
                { key: 'title', header: 'Сеанс', width: 'minmax(240px, 1fr)', render: ({ id, title }) => (
                  <div className="invoice-identity"><span>{title}</span><small>№ {sessionNumber(id)}</small></div>
                ) },
                {
                  key: 'updatedAt', header: 'Последнее обновление', width: '190px',
                  render: ({ updatedAt }) => dateFormat.format(updatedAt),
                },
                {
                  key: 'action', header: 'Действие', width: '155px',
                  render: ({ id, title }) => id === currentDocument.id ? 'Текущий сеанс' : (
                    <Button
                      className="secondary"
                      aria-label={`Открыть ${title}, № ${sessionNumber(id)}`}
                      disabled={saving || opening !== null}
                      onClick={() => void open(id)}
                    >
                      {opening === id ? 'Открываем…' : 'Открыть'}
                    </Button>
                  ),
                },
              ]}
            />
          )}
        </>
      )}
    </main>
  );
}
