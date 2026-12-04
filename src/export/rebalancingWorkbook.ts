import { skippedReasonLabel } from '../features/rebalancing/skippedRebalance';
import ExcelJS from 'exceljs';
import { moneyProduct } from '../domain/money';
import { buildSkuOrder } from '../domain/skuOrder';
import type { PurchaseDemandLine } from '../domain/purchaseDemand';
import {
  acceptedEconomicDiagnostics,
  type AcceptedTransfer,
  type RebalanceConfig,
  type RebalanceIssue,
  type RebalanceProposal,
  type RebalanceSnapshot,
} from '../domain/rebalancing';
export interface RebalancingExportInput {
  snapshot: RebalanceSnapshot;
  config: RebalanceConfig;
  proposal: RebalanceProposal | null;
  accepted: AcceptedTransfer[];
  purchaseDemand: PurchaseDemandLine[];
  issues: RebalanceIssue[];
  workspaceId: string;
  exportedAt: string;
  rejectedLineIds?: string[];
  selectedLineIds?: string[];
}
export async function buildRebalancingWorkbook(
  input: RebalancingExportInput,
): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook(),
    { snapshot, proposal, accepted } = input;
  const branches = new Map(snapshot.branches.map((b) => [b.id, b.name])),
    skus = new Map(snapshot.skus.map((s) => [s.skuCode, s]));
  const compareSku = buildSkuOrder(snapshot.skus.map((sku) => sku.skuCode));
  const inSourceOrder = <T extends { skuCode?: string }>(rows: Iterable<T>) =>
    [...rows].sort((left, right) => {
      if (left.skuCode === undefined) return right.skuCode === undefined ? 0 : 1;
      if (right.skuCode === undefined) return -1;
      return compareSku(left.skuCode, right.skuCode);
    });
  const sheet = (name: string, headers: string[]) => {
    const s = wb.addWorksheet(name);
    s.addRow(headers);
    s.getRow(1).font = { bold: true, color: { argb: 'FF17212B' } };
    s.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFEDF3FF' },
    };
    s.views = [{ state: 'frozen', ySplit: 1 }];
    s.columns = headers.map((h) => ({ width: h.length > 20 ? 42 : 22 }));
    s.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: headers.length },
    };
    return s;
  };
  const headers = [
    'Код',
    'Отправитель',
    'Получатель',
    'Количество',
    'Ед.',
    'Цена MIN/MAX, ₽',
    'Сумма по цене MIN/MAX, ₽',
    'Решение',
  ];
  const acceptedSheet = sheet('Принятые', [
    ...headers,
    'ID перемещения',
    'Принято в',
    'Расчёт',
    'Сохранённые условия',
  ]);
  const proposedSheet = sheet('Предложения', [
    ...headers,
    'Строка расчёта',
    'Отмечено',
  ]);
  const movement = (t: {
    skuCode: string;
    fromBranchId: string;
    toBranchId: string;
    qty: number;
    document?: AcceptedTransfer['document'];
  }) => {
    const sku = skus.get(t.skuCode),
      frozen = t.document,
      price = frozen ? frozen.unitPrice : sku?.referencePrice ?? null;
    return [
      t.skuCode,
      frozen ? frozen.fromName : branches.get(t.fromBranchId) ?? t.fromBranchId,
      frozen ? frozen.toName : branches.get(t.toBranchId) ?? t.toBranchId,
      t.qty,
      frozen ? frozen.unit : sku?.unit ?? null,
      price,
      price === null ? null : moneyProduct(t.qty, price),
    ];
  };
  for (const t of inSourceOrder(accepted))
    acceptedSheet.addRow([
      ...movement(t),
      'Проведено · учтено в прогнозе перемещений',
      t.transferId,
      t.acceptedAt,
      t.sourceRunId,
      JSON.stringify(t.acceptedConfig),
    ]);
  for (const t of inSourceOrder(proposal?.transfers ?? [])) {
    if (
      accepted.some(
        (a) =>
          a.sourceRunId === proposal!.runId &&
          a.sourceLineId === t.sourceLineId,
      )
    )
      continue;
    proposedSheet.addRow([
      ...movement(t),
      input.rejectedLineIds?.includes(t.sourceLineId)
        ? 'Отклонено — не учтено'
        : 'Предложено — не учтено',
      t.sourceLineId,
      input.selectedLineIds?.includes(t.sourceLineId)
        ? 'Да (не принято)'
        : 'Нет',
    ]);
  }
  for (const s of [acceptedSheet, proposedSheet]) {
    s.getColumn(4).numFmt = '#,##0.############';
    s.getColumn(6).numFmt = '#,##0.00';
    s.getColumn(7).numFmt = '#,##0.00';
  }
  const summary = sheet('Сводка', [
    'Код',
    'Подразделение',
    'Ед.',
    'Остаток по отчёту',
    'Принятый вход',
    'Принятый выход',
    'Прогноз остатка',
    'Нужно без перемещений',
    'Прогноз закупки',
    'Цена закупки, ₽',
    'Текущая сумма, ₽',
  ]);
  for (const l of inSourceOrder(input.purchaseDemand))
    summary.addRow([
      l.skuCode,
      l.branch,
      skus.get(l.skuCode)?.unit ?? null,
      l.stock,
      l.acceptedIncomingQty,
      l.acceptedOutgoingQty,
      l.projectedStock,
      l.originalNeed,
      l.purchaseQty,
      l.unitPrice,
      l.purchaseAmount,
    ]);
  summary.getColumn(10).numFmt = '#,##0.00';
  summary.getColumn(11).numFmt = '#,##0.00';
  const issues = sheet('Исключения', [
    'Код проверки',
    'Уровень',
    'Код товара',
    'Подразделение',
    'Строка отчёта',
    'Сообщение',
    'Отправитель',
    'Получатель',
    'Сумма, ₽',
    'Порог, ₽',
  ]);
  const unique = new Map(
    [
      ...input.issues,
      ...(proposal?.exclusions.filter((i) => !i.code.startsWith('ACCEPTED_')) ??
        []),
      ...acceptedEconomicDiagnostics(snapshot, accepted),
    ].map((i) => [JSON.stringify(i), i]),
  );
  for (const i of inSourceOrder(unique.values()))
    issues.addRow([
      i.code,
      i.severity,
      i.skuCode ?? null,
      i.branchId ? (branches.get(i.branchId) ?? i.branchId) : null,
      i.sourceRow,
      i.message,
      i.fromBranchId ? (branches.get(i.fromBranchId) ?? i.fromBranchId) : null,
      i.toBranchId ? (branches.get(i.toBranchId) ?? i.toBranchId) : null,
      i.amount ?? null,
      i.threshold ?? null,
    ]);
  const skippedSheet = sheet('Не распределено', [
    'Код',
    'Товар',
    'Ед.',
    'Остаточная потребность до перемещений',
    'Предложено переместить',
    'Осталось к покрытию',
    'Цена MIN/MAX, ₽',
    'Сумма непокрытого остатка, ₽',
    'Причина',
  ]);
  const skippedRecipients = sheet('Получатели с остатком', [
    'Код',
    'Подразделение',
    'Ед.',
    'Нужно',
    'Предложено переместить',
    'Осталось',
  ]);
  for (const skipped of inSourceOrder(proposal?.skippedSkus ?? [])) {
    const sku = skus.get(skipped.skuCode),
      price = sku?.referencePrice ?? null;
    skippedSheet.addRow([
      skipped.skuCode,
      sku?.name ?? skipped.skuCode,
      sku?.unit ?? null,
      skipped.neededQty,
      skipped.deliverableQty,
      skipped.missingQty,
      price,
      price === null ? null : moneyProduct(skipped.missingQty, price),
      skippedReasonLabel[skipped.reason],
    ]);
    for (const recipient of skipped.recipients)
      skippedRecipients.addRow([
        skipped.skuCode,
        branches.get(recipient.branchId) ?? recipient.branchId,
        sku?.unit ?? null,
        recipient.neededQty,
        recipient.deliverableQty,
        Math.max(0, recipient.neededQty - recipient.deliverableQty),
      ]);
  }
  skippedSheet.getColumn(7).numFmt = '#,##0.00';
  skippedSheet.getColumn(8).numFmt = '#,##0.00';
  const parameters = sheet('Параметры', ['Параметр', 'Значение']);
  parameters.addRows([
    ['Снимок', snapshot.snapshotId],
    ['Сеанс', input.workspaceId],
    ['Выгружено в', input.exportedAt],
    ['Расчёт', proposal?.runId ?? null],
    ['Версия алгоритма', proposal?.algorithmVersion ?? null],
    [
      'Правило распределения',
      'Для каждого SKU расчёт сравнивает планы всех доноров и получателей; неполное покрытие сети или получателя разрешено. Приоритеты по порядку: больше полностью покрытых получателей, больше доставленного количества, меньше отправок, больший средний запас задействованных доноров после отправок относительно MAX. Каждая частичная или полная строка проходит денежный минимум SKU × донор × получатель либо условие «Остаток». При лимите поиска показан лучший проверенный допустимый план, а коды отмечены в исключениях.',
    ],
    ['Участие подразделений', proposal?.participationFingerprint ?? null],
    ['Исходная ревизия принятых', proposal?.baseAcceptedRevision ?? null],
    ['Отпечаток входов', proposal?.inputFingerprint ?? null],
    ['Получатель', input.config.recipientTrigger],
    ['Цель получателя, %', input.config.receiverPct],
    ['Маршруты', input.config.routeConfig.mode],
    ['Условия текущие', JSON.stringify(input.config)],
    ['Условия предложения', proposal ? JSON.stringify(proposal.config) : null],
    [
      'Пояснение',
      'В прогнозе учтены проведённые перемещения из листа «Принятые».',
    ],
    [
      'Деньги',
      'Неизвестные цены и суммы оставлены пустыми. Стоимость логистики не рассчитывается.',
    ],
    [
      'Ручные количества',
      'Сводка показывает прогноз по проведённым перемещениям. Файлы поставщика используют данные последнего пересчёта заказов.',
    ],
  ]);
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}
