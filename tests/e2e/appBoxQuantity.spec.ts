import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type FrameLocator, type Page, type Request, type Route } from '@playwright/test';
import { seedSupplierAssignments } from '../../src/domain/supplierAssignments';
import { createSupplierCatalog } from '../../src/domain/supplierCatalog';
import { workspaceFromState } from '../../src/app/workspaceSession';
import { sharedCatalogFromLocal } from '../../src/domain/sharedSupplierCatalog';
import { payloadHeaderId, seedPayload, type WorkingDocumentBridge } from '../../src/appbox/documentValue';
import { rebalanceAppState } from '../fixtures/rebalanceAppState';
import { buildWorkbook } from '../fixtures/workbookBuilders';

// Run with the isolated AppBox browser-test server listening at this URL.
const origin = process.env.BOOST_APPBOX_TEST_ORIGIN;
test.skip(!origin, 'Requires the isolated AppBox test server');

async function login(page: Page, login: string, password: string) {
  await page.goto(origin + '/login');
  await page.getByLabel('Логин', { exact: true }).fill(login);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
}

async function headers(page: Page) {
  const { csrfToken } = await (await page.request.get(origin + '/api/auth/csrf')).json();
  return { Origin: origin!, 'X-CSRF-Token': csrfToken };
}

async function command(page: Page, path: string, data: object, method = 'POST') {
  const response = await page.request.fetch(origin + path, { method, headers: await headers(page), data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function openOrders(frame: FrameLocator) {
  await frame.getByRole('button', { name: 'Заказы', exact: true }).click();
}

async function pauseWorkUpdate(page: Page, matches: (recordId: string) => boolean) {
  const endpoint = '**/api/apps/*/working-document';
  const isUpdate = (request: Request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/working-document')) return false;
    const body = request.postDataJSON();
    return body.method === 'command' && body.input.kind === 'batch' &&
      body.input.operations.some((op: {kind:string; collection:string; recordId:string}) =>
        op.kind === 'update' && op.collection === 'work' && matches(op.recordId));
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let paused = false;
  const handle = async (route: Route) => {
    if (!paused && isUpdate(route.request())) {
      paused = true;
      await gate;
    }
    await route.fallback();
  };
  await page.route(endpoint, handle);
  return {
    waitForStart: () => page.waitForRequest(isUpdate, { timeout: 8000 }),
    waitForResult: () => page.waitForResponse(response => isUpdate(response.request()), { timeout: 8000 }),
    resume: release,
  };
}

test('real AppBox isolates cell saves and conditions and releases hidden transfer fields', async ({ browser, page }) => {
  test.setTimeout(180000);
  await login(page, 'owner', 'browser owner password');
  await expect(page.getByRole('region', { name: 'Рабочий стол', exact: true })).toBeVisible();
  const archive = await readFile('dist/ORDERS_AUTO.appbox.zip');
  const response = await page.request.post(origin + '/api/admin/uploads/install', {
    headers: await headers(page),
    multipart: {
      commandId: randomUUID(),
      options: JSON.stringify({ sourceHash: createHash('sha256').update(archive).digest('hex') }),
      file: { name: 'ORDERS_AUTO.appbox.zip', mimeType: 'application/zip', buffer: archive },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { app, version } = (await response.json()).result;
  await command(page, `/api/admin/apps/${app.id}/versions/${version.id}/publish`, {
    commandId: randomUUID(), expectedPublicationEpoch: 0,
  });
  const reader = await command(page, '/api/admin/users', {
    commandId: randomUUID(), login: 'boost-colleague', displayName: 'Коллега Буста', role: 'employee',
    grants: [{ appId: app.id, permission: 'use' }],
  });
  const { targetId: spaceId } = await command(page, '/api/admin/spaces', {
    commandId: randomUUID(), name: 'Проверка Буста', description: '',
  });
  const spacePath = `/api/admin/spaces/${spaceId}`;
  const space = async () => (await page.request.get(origin + spacePath)).json();
  for (const id of [(await (await page.request.get(origin + '/api/auth/me')).json()).user.id, reader.targetId]) {
    await command(page, `${spacePath}/members/${id}`, {
      commandId: randomUUID(), expectedRevision: (await space()).revision, member: true,
    }, 'PUT');
  }
  const { app: published } = await (await page.request.get(origin + `/api/admin/apps/${app.id}`)).json();
  await command(page, `${spacePath}/apps/${app.id}/placement`, {
    commandId: randomUUID(), expectedRevision: (await space()).revision, expectedAppRevision: published.revision,
    placement: { position: 0 },
  }, 'PUT');
  const state = rebalanceAppState();
  const secondSku = { ...state.minMax!.skus[0]!, code: 'SKU2', name: 'Соседняя строка', article: 'A2' };
  state.minMax!.skus.push(secondSku);
  state.minMax!.branchStocks.push(...state.minMax!.branchStocks.map(row => ({ ...row, skuCode: 'SKU2' })));
  state.suppliers!.history.push({ ...state.suppliers!.history[0]!, skuCode: 'SKU2', skuName: secondSku.name });
  state.supplierAssignments = seedSupplierAssignments(state.suppliers!.history);
  const catalog = createSupplierCatalog(state)!;
  state.edits = [
    { branch: 'Получатель', skuCode: 'SKU1', qty: 15 },
    { branch: 'Получатель', skuCode: 'SKU2', qty: 20 },
  ];
  state.workspaceRevision = 1;
  const records = await seedPayload('work', { workspace: workspaceFromState(state), files: [], catalog, catalogSource: null });
  const catalogRecords = await seedPayload('catalog', sharedCatalogFromLocal(catalog));
  const spaceUrl = `${origin}/apps/${app.slug}?space=${spaceId}`;
  await page.goto(spaceUrl);
  const setup = page.frameLocator('iframe');
  await expect(setup.getByRole('navigation', { name: 'Основная навигация' })).toBeVisible();
  const intake = setup.locator('body').evaluate(async (_body, seed) => {
    const sdk = (window as unknown as { AppBoxWorkingDocument: WorkingDocumentBridge }).AppBoxWorkingDocument;
    for (const row of seed.catalogRecords) await sdk.base!.command({ ...row, kind: 'insert', commandId: crypto.randomUUID() });
    const created = await sdk.openOrCreate({ commandId: crypto.randomUUID(), title: 'Проверка двух редакторов Буста',
      intakeKey: seed.intakeKey, initialData: { formatVersion: 1, records: seed.records } });
    return created.document;
  }, { catalogRecords, records, intakeKey: createHash('sha256').update('boost-fixture').digest('hex') });
  await page.getByRole('dialog', { name: 'Открыть рабочую сессию' }).getByRole('button', { name: 'Продолжить' }).click();
  const document = await intake;
  const other = await browser.newContext();
  try {
    const colleague = await other.newPage();
    await login(colleague, 'boost-colleague', reader.temporaryPassword);
    await colleague.getByLabel('Новый пароль', { exact: true }).fill('boost browser collaborator password');
    await colleague.getByLabel('Повторите пароль', { exact: true }).fill('boost browser collaborator password');
    await colleague.getByRole('button', { name: 'Сохранить пароль', exact: true }).click();
    await expect(colleague.getByRole('region', { name: 'Рабочий стол', exact: true })).toBeVisible();
    const url = `${spaceUrl}&document=${document.id}`;
    await Promise.all([page.goto(url), colleague.goto(url)]);
    const a = page.frameLocator('iframe'), b = colleague.frameLocator('iframe');
    await Promise.all([openOrders(a), openOrders(b)]);
    await a.locator('.order-cell').first().click();
    await b.getByRole('button', { name: /^Все заказы / }).first().click();
    const aQty = a.getByLabel('Количество SKU1', { exact: true });
    const bQty = b.getByLabel('Количество SKU1 Получатель', { exact: true });
    const neighbor = b.getByLabel('Количество SKU2 Получатель', { exact: true });
    await expect(aQty).toHaveValue('15');
    await expect(bQty).toHaveValue('15');
    await test.step('15 → 27 while a colleague edits a transfer threshold, then reconcile and download for 1C', async () => {
      const csv = async () => {
        const file = page.waitForEvent('download', { timeout: 8000 });
        await a.getByRole('button', { name: 'Скачать CSV заказа', exact: true }).click();
        return readFile(await (await file).path(), 'utf8');
      };
      expect(await csv()).toContain(';15;шт;100;1500');
      await aQty.click();
      await expect(aQty).toBeEditable();
      await aQty.fill('27');
      await aQty.press('Enter');
      await expect(bQty).toHaveValue('27');
      await b.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await b.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();
      await b.getByRole('tab', { name: 'Условия', exact: true }).click();
      const threshold = b.getByLabel('Порог суммы SKU', { exact: true });
      await threshold.click();
      await expect(threshold).toBeEditable();
      await threshold.fill('7891');
      expect(await csv()).toContain(';27;шт;100;2700');
      await expect(threshold).toHaveValue('7891');
      await threshold.press('Enter');
      await expect(threshold).not.toBeEditable();
      await expect(threshold).toHaveAttribute('aria-busy', 'false');
      await expect(threshold).toHaveValue('7891');
      await openOrders(b);
      await b.locator('.order-cell').first().click();
      await b.getByRole('button', { name: 'Сверить счёт', exact: true }).click();
      await expect(b.getByText('Состав из выгрузки', { exact: true })).toBeVisible();
      await expect(b.getByRole('cell', { name: '4 700,00 ₽', exact: true })).toBeVisible();
      await b.getByLabel('Файл счёта поставщика').setInputFiles({
        name: 'supplier.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: Buffer.from(buildWorkbook([
          ['Код 1С', 'Артикул', 'Наименование', 'Кол-во', 'Ед.', 'Цена', 'Сумма'],
          ['SKU1', 'A1', 'Товар для перемещения', 27, 'шт', 100, 2700],
          ['SKU2', 'A2', 'Соседняя строка', 20, 'шт', 100, 2000],
        ])),
      });
      await b.getByRole('button', { name: 'Сравнить', exact: true }).click();
      await b.getByLabel('Режим корректировки').selectOption('order');
      const file = colleague.waitForEvent('download', { timeout: 8000 });
      await b.getByRole('button', { name: 'CSV для 1С', exact: true }).click();
      const lines = await readFile(await (await file).path(), 'utf8');
      expect(lines).toContain('A1;Товар для перемещения;27;шт;100;2700');
      expect(lines).toContain('A2;Соседняя строка;20;шт;100;2000');
      await openOrders(b);
      await b.getByRole('button', { name: /^Все заказы / }).first().click();
      await expect(bQty).toHaveValue('27');
    });
    await aQty.click();
    await expect(aQty).toBeEditable();
    await aQty.fill('12');
    await expect(bQty).toHaveClass(/appbox-quantity-busy/);
    await expect(bQty).toHaveValue('27');
    await expect(bQty).not.toBeEditable();
    await expect(b.getByRole('tooltip')).toHaveCount(0);
    await bQty.hover();
    await expect(b.getByRole('tooltip')).toHaveText('Редактируется');
    await neighbor.click();
    await expect(neighbor).toBeEditable();
    await neighbor.fill('18');
    await bQty.hover();
    await expect(b.getByRole('tooltip')).toBeVisible();
    await aQty.press('Enter');
    await expect(bQty).toHaveValue('12');
    await expect(bQty).not.toHaveClass(/appbox-quantity-busy/);
    await expect(b.getByRole('tooltip')).toHaveCount(0);
    await expect(neighbor).toHaveValue('18');
    const exportCsv = a.getByRole('button', { name: 'Скачать CSV заказа', exact: true });
    await exportCsv.click();
    await expect(a.getByRole('dialog', { name: 'Состав заказа' }).getByText(/Коллега редактирует/)).toBeVisible();
    await neighbor.press('Escape');
    await expect(neighbor).toHaveValue('20');
    const aNeighbor = a.getByLabel('Количество SKU2', { exact: true });
    await expect(aNeighbor).not.toHaveClass(/appbox-quantity-busy/);
    await aNeighbor.click();
    await expect(aNeighbor).toBeEditable();
    await aNeighbor.press('Escape');
    await bQty.click();
    await expect(bQty).toBeEditable();
    await expect(bQty).toHaveValue('12');
    await bQty.fill('13');
    await b.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await b.getByRole('dialog', { name: 'Закрыть карточку без сохранения?' }).getByRole('button', { name: 'Закрыть без сохранения' }).click();
    await expect(aQty).toHaveValue('12');
    await expect(aQty).not.toHaveClass(/appbox-quantity-busy/);
    // The underlying page must be usable after both dialogs close together.
    await b.getByRole('button', { name: /^Все заказы / }).first().click({ timeout: 5000 });

    await expect(exportCsv).toBeEnabled();
    const delayedQty = await pauseWorkUpdate(page, id => id.startsWith('00000000-0001-8'));
    try {
      await aQty.click();
      await expect(aQty).toBeEditable();
      await aQty.fill('15');
      await expect(exportCsv).toBeDisabled();
      const started = delayedQty.waitForStart();
      await aQty.press('Enter');
      await started;
      await expect(exportCsv).toBeDisabled();
      await neighbor.click();
      await expect(neighbor).toBeEditable();
      await neighbor.fill('17');
      await neighbor.press('Enter');
      await expect(neighbor).toHaveValue('17');
      await expect(neighbor).not.toBeEditable();
      await expect(aNeighbor).toHaveValue('17');
      await expect(bQty).toHaveValue('12');
    } finally {
      delayedQty.resume();
    }
    await expect(bQty).toHaveValue('15');
    await expect(exportCsv).toBeEnabled();

    // AppBox commits the quantity, then both automatic replies disappear.
    const writes: unknown[] = [];
    const endpoint = '**/api/apps/*/working-document';
    const loseReplies = async (route: Route) => {
      const { method, input } = route.request().postDataJSON();
      if (method !== 'command' || input.kind !== 'batch' ||
          !input.operations.some((op: {kind:string; recordId:string}) =>
            op.kind === 'update' && op.recordId.startsWith('00000000-0001-8'))) return route.fallback();
      writes.push(input);
      const ack = await route.fetch();
      expect(ack.ok(), await ack.text()).toBe(true);
      if (writes.length <= 2) return route.fulfill({
        status: 503, json: { code: 'INTERNAL', message: 'Нет ответа', requestId: 'test' },
      });
      expect(await ack.json()).toMatchObject({ replayed: true });
      await route.fulfill({ response: ack });
    };
    await page.route(endpoint, loseReplies);
    await aQty.click();
    await expect(aQty).toBeEditable();
    await aQty.fill('10');
    await aQty.press('Enter');
    const verify = a.getByRole('dialog', { name: 'Состав заказа' }).getByRole('button', { name: 'Проверить сохранение' });
    await expect(verify).toBeVisible();
    await expect(exportCsv).toBeDisabled();
    await expect(bQty).toHaveValue('10');
    // A replay of the receipt for 10 must not roll back a colleague's newer 14.
    await bQty.click();
    await expect(bQty).toBeEditable();
    await bQty.fill('14');
    await bQty.press('Enter');
    await expect(bQty).not.toBeEditable();
    await expect(bQty).toHaveValue('14');
    await verify.click();
    await expect(aQty).toHaveValue('14');
    await expect(exportCsv).toBeEnabled();
    await page.unroute(endpoint, loseReplies);
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
    expect(writes[0]).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ collection: 'catalog', scope: 'base' }),
    ]) });
    const download = page.waitForEvent('download', {timeout: 6000});
    await exportCsv.click();
    const csv = await readFile(await (await download).path(), 'utf8');
    expect(csv.split(/\r?\n/).find(row => row.startsWith('SKU1;'))?.split(';')[5]).toBe('14');
    await expect(a.getByRole('button', { name: 'Скачать CSV ещё раз' })).toBeEnabled();
    await a.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await b.getByRole('button', { name: 'Закрыть', exact: true }).click();

    const orderMinimum = (frame: FrameLocator) => frame.getByLabel('Минимальная сумма закупки, ₽', { exact: true });
    await orderMinimum(a).click();
    await expect(orderMinimum(a)).toBeEditable();
    await orderMinimum(a).fill('100');
    await expect(orderMinimum(b)).toHaveClass(/appbox-quantity-busy/);
    await expect(orderMinimum(b)).not.toBeEditable();
    await orderMinimum(a).press('Enter');
    await expect(orderMinimum(b)).toHaveValue('100');

    for (const frame of [a, b]) {
      await frame.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();
      await frame.getByRole('tab', { name: 'Условия', exact: true }).click();
    }
    const target = (frame: FrameLocator) => frame.getByRole('slider', { name: 'Цель получателя', exact: true });
    const editTarget = (frame: FrameLocator) => frame.getByRole('button', { name: 'Изменить · Цель получателя', exact: true });
    await expect(target(a)).toBeDisabled();
    await expect(target(b)).toBeDisabled();
    await editTarget(a).click();
    await expect(target(a)).toBeEnabled();
    await expect(target(a)).toBeFocused();
    await expect(editTarget(b)).toBeDisabled();
    await target(a).press('ArrowLeft');
    await expect(target(a)).toHaveValue('95');
    await expect(target(b)).toHaveValue('100');
    await expect(target(b)).toBeDisabled();
    await target(a).press('Enter');
    await expect(target(b)).toHaveValue('95');
    await expect(editTarget(b)).toBeEnabled();
    await editTarget(b).click();
    await expect(target(b)).toBeEnabled();
    await target(b).press('ArrowLeft');
    await expect(target(b)).toHaveValue('90');
    await expect(target(a)).toHaveValue('95');
    await target(b).press('Escape');
    await expect(target(b)).toHaveValue('95');
    await expect(editTarget(a)).toBeEnabled();

    const transferMinimum = (frame: FrameLocator) => frame.getByLabel('Порог суммы SKU', { exact: true });
    await transferMinimum(a).click();
    await expect(transferMinimum(a)).toBeEditable();
    await transferMinimum(a).fill('4500');
    await expect(transferMinimum(b)).toHaveClass(/appbox-quantity-busy/);
    await expect(transferMinimum(b)).not.toBeEditable();
    await transferMinimum(a).press('Enter');
    await expect(transferMinimum(b)).toHaveValue('4500');
    await test.step('a paused minimum releases its lease and does not block the order page', async () => {
      await transferMinimum(a).click();
      await expect(transferMinimum(a)).toBeEditable();
      await transferMinimum(a).fill('7891');
      await openOrders(a);
      await expect(transferMinimum(b)).not.toHaveClass(/appbox-quantity-busy/);
      await a.locator('.order-cell').first().click();
      const file = page.waitForEvent('download', { timeout: 8000 });
      await a.getByRole('button', { name: /^Скачать CSV (заказа|ещё раз)$/ }).click();
      expect(await readFile(await (await file).path(), 'utf8')).toContain(';14;шт;100;1400');
      await a.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await a.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();
      await a.getByRole('tab', { name: 'Условия', exact: true }).click();
      await expect(transferMinimum(a)).toHaveValue('7891');
      await expect(transferMinimum(b)).toHaveValue('4500');
      await a.getByRole('button', { name: 'Продолжить', exact: true }).click();
      await expect(transferMinimum(a)).toBeEditable();
      await expect(transferMinimum(a)).toHaveValue('7891');
      await transferMinimum(a).press('Enter');
      await expect(transferMinimum(b)).toHaveValue('7891');
    });

    await openOrders(b);
    await b.getByRole('button', { name: /^Все заказы / }).first().click();
    await neighbor.click();
    await expect(neighbor).toBeEditable();
    await neighbor.fill('18');
    const recipient = (frame: FrameLocator) => frame.getByLabel('Получатель', { exact: true });
    const conditionSaved = page.waitForResponse(response => {
      const request = response.request();
      if (request.method() !== 'POST' || !request.url().endsWith('/working-document')) return false;
      const body = request.postDataJSON();
      return body.method === 'command' && body.input.kind === 'batch' &&
        body.input.operations[0]?.recordId.startsWith('00000000-0003-8');
    });
    await recipient(a).selectOption('BELOW_MAX');
    expect((await conditionSaved).ok()).toBe(true);
    await expect(neighbor).toHaveValue('18');
    await neighbor.press('Enter');
    await expect(neighbor).not.toBeEditable();
    await expect(neighbor).toHaveAttribute('aria-busy', 'false');
    await expect(neighbor).toHaveValue('18');

    await openOrders(a);
    await a.locator('.order-cell').first().click();
    await expect(aNeighbor).toHaveValue('18');
    await a.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await a.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();

    await test.step('calculate transfers while another employee has an unfinished order', async () => {
      await neighbor.click();
      await expect(neighbor).toBeEditable();
      await neighbor.fill('19');
      await a.getByRole('button', { name: 'Рассчитать перемещения', exact: true }).click();
      await expect(a.getByRole('button', { name: 'Открыть перемещение Донор А → Получатель' })).toBeVisible();
      await expect(neighbor).toHaveValue('19');
      await neighbor.press('Enter');
      await expect(neighbor).toHaveAttribute('aria-busy', 'false');
      await expect(neighbor).not.toBeEditable();
      await expect(neighbor).toHaveValue('19');
      await openOrders(a);
      await a.locator('.order-cell').first().click();
      await expect(aNeighbor).toHaveValue('19');
      await a.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await a.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();
    });
    const publishing = await pauseWorkUpdate(page, id => id === payloadHeaderId);
    try {
      const started = publishing.waitForStart();
      await a.getByRole('button', { name: 'Рассчитать перемещения', exact: true }).click();
      await started;
      await neighbor.click();
      await expect(b.getByRole('alert').filter({ hasText: 'Сеанс сохраняется. Повторите открытие поля.' })).toBeVisible();
      await expect(neighbor).not.toBeEditable();
      const confirmed = publishing.waitForResult();
      publishing.resume();
      expect((await confirmed).ok()).toBe(true);
    } finally {
      publishing.resume();
    }
    await neighbor.click();
    await expect(neighbor).toBeEditable();
    await neighbor.fill('16');
    await neighbor.press('Enter');
    await expect(neighbor).toHaveValue('16');
    await expect(neighbor).not.toBeEditable();
    await expect(neighbor).toHaveAttribute('aria-busy', 'false');

    await b.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await b.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Перемещения', exact: true }).click();
    await b.getByRole('tab', { name: 'Условия', exact: true }).click();
    await expect(recipient(b)).toHaveValue('BELOW_MAX');
    for (const frame of [a, b]) {
      await frame.getByRole('tab', { name: 'Результаты', exact: true }).click();
      await frame.getByRole('button', { name: 'Открыть перемещение Донор А → Получатель' }).click();
    }

    const transfer = (frame: FrameLocator) => frame.getByLabel('Количество SKU1', { exact: true });
    const oldQuantity = Number(await transfer(a).inputValue());
    await transfer(a).click();
    await expect(transfer(a)).toBeEditable();
    await transfer(a).fill(String(oldQuantity - 1));
    await expect(transfer(b)).toHaveClass(/appbox-quantity-busy/);
    const search = a.getByLabel('Поиск по составу перемещения');
    await search.fill('НЕТ-ТАКОЙ-СТРОКИ');
    await expect(transfer(a)).toHaveCount(0);
    await expect(transfer(b)).not.toHaveClass(/appbox-quantity-busy/);
    await search.fill('');
    await transfer(a).locator('..').getByRole('button', { name: 'Открыть заново', exact: true }).click();
    await expect(transfer(a)).toBeEditable();
    await expect(transfer(a)).toHaveValue(String(oldQuantity - 1));
    await expect(transfer(b)).toHaveClass(/appbox-quantity-busy/);
    await search.fill('НЕТ-ТАКОЙ-СТРОКИ');
    await expect(transfer(a)).toHaveCount(0);
    await expect(transfer(b)).not.toHaveClass(/appbox-quantity-busy/);
    await transfer(b).click();
    await expect(transfer(b)).toBeEditable();
    await transfer(b).fill(String(oldQuantity - 2));
    await transfer(b).press('Enter');
    await expect(transfer(b)).not.toBeEditable();
    await expect(transfer(b)).toHaveAttribute('aria-busy', 'false');
    await expect(transfer(b)).toHaveValue(String(oldQuantity - 2));

    await search.fill('');
    await expect(transfer(a)).toHaveValue(String(oldQuantity - 1));
    await expect(transfer(a)).not.toBeEditable();
    const reopen = transfer(a).locator('..').getByRole('button', { name: 'Открыть заново', exact: true });
    await reopen.click({ timeout: 5000 });
    await expect(transfer(a)).toBeEditable();
    await expect(transfer(a)).toHaveValue(String(oldQuantity - 2));
    await a.getByRole('button', { name: 'Вернуть мой ввод', exact: true }).click();
    await expect(transfer(a)).toHaveValue(String(oldQuantity - 1));
    await expect(transfer(b)).toHaveValue(String(oldQuantity - 2));
    await transfer(a).press('Escape');
    await test.step('close a transfer after a lost response and verify the same write outside the drawer', async () => {
      writes.length = 0;
      await page.route(endpoint, loseReplies);
      await transfer(a).click();
      await expect(transfer(a)).toBeEditable();
      await transfer(a).fill(String(oldQuantity - 3));
      await transfer(a).press('Enter');
      const drawer = a.getByRole('dialog', { name: 'Состав перемещения' });
      await expect(drawer.getByRole('button', { name: 'Проверить сохранение' })).toBeVisible();
      await expect(drawer.getByText('Сохраняем изменения…')).toHaveCount(0);
      await a.getByRole('button', { name: 'Закрыть карточку', exact: true }).click();
      await expect(drawer).toHaveCount(0);
      await a.getByRole('button', { name: 'Проверить сохранение' }).click();
      await expect(a.getByText('Сохранение требует проверки')).toHaveCount(0);
      expect(writes).toEqual([writes[0], writes[0], writes[0]]);
      await page.unroute(endpoint, loseReplies);
      await expect(transfer(b)).toHaveValue(String(oldQuantity - 3));
      await a.getByRole('button', { name: 'Открыть перемещение Донор А → Получатель' }).click();
      await expect(transfer(a)).toHaveValue(String(oldQuantity - 3));
    });
    await test.step('changing and removing the primary supplier releases the old draft in both drawers', async () => {
      for (const frame of [a, b]) await frame.getByRole('button', { name: 'Закрыть карточку', exact: true }).click();
      await openOrders(b);
      await b.locator('.order-cell').first().click();
      const single = b.getByLabel('Количество SKU1', { exact: true });
      await single.click();
      await expect(single).toBeEditable();
      await single.fill('23');
      await a.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Поставщики', exact: true }).click();
      const links = a.getByRole('dialog', { name: 'Связи товара', exact: true });
      const openLinks = a.getByRole('button', { name: 'Связи SKU1', exact: true });
      await openLinks.click();
      const next = catalog.suppliers!.find(name => name !== state.suppliers!.suppliers[0])!;
      await links.getByRole('combobox', { name: 'Основной поставщик', exact: true }).selectOption(next);
      await links.getByRole('button', { name: 'Сделать основным', exact: true }).click();
      await expect(links).toHaveCount(0);
      await expect(single).toHaveCount(0);
      await expect(b.getByRole('dialog', { name: 'Состав заказа' })).toContainText('Правка отменена для SKU1');
      await b.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await b.getByRole('button', { name: 'Все заказы ' + next, exact: true }).click();
      await expect(bQty).not.toHaveValue('23');
      await bQty.click();
      await expect(bQty).toBeEditable();
      await expect(bQty).not.toHaveValue('23');
      await bQty.fill('24');
      await openLinks.click();
      await links.getByRole('button', { name: 'Снять основного', exact: true }).click();
      await a.getByRole('button', { name: 'Снять', exact: true }).click();
      await expect(links).toHaveCount(0);
      await expect(bQty).toHaveCount(0);
      await expect(b.getByText(/Правка отменена для SKU1/)).toBeVisible();
      await expect(b.getByRole('button', { name: /ZIP по всей сети/ })).toBeEnabled();
      await expect.poll(() => b.locator('body').evaluate(async () => {
        const sdk = (window as unknown as { AppBoxWorkingDocument: WorkingDocumentBridge }).AppBoxWorkingDocument;
        const { document } = await sdk.read({ collection: 'work', limit: 1 });
        return (await sdk.changes!(document.revision)).busyFields.filter(row => row.collection === 'work').length;
      })).toBe(0);
    });
  } finally {
    await other.close().catch(() => undefined);
  }
});
