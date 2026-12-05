import * as XLSX from 'xlsx';
import { readInvoiceIssuerInns } from './invoiceIssuer';
import { decimal, decimalNumber } from '../domain/decimal';
import type { InvoiceItem } from '../domain/invoices';
import { moneyProduct, moneySum } from '../domain/money';
import { normalizeKey, normalizeText, parseOptionalNumber } from '../domain/normalize';

type Cells = Map<number, XLSX.CellObject>;
type SheetRows = Array<[number, Cells]>;

interface Header {
  rowNumber: number;
  code: number;
  article: number;
  name: number;
  quantity: number;
  unit: number;
  price: number;
  amount: number;
}

type InvoicePayable = { amount: number; row: number; sheet?: string };

export interface ParsedInvoice {
  items: InvoiceItem[];
  warnings: string[];
  skippedRows?: number;
  issuerInns?: string[];
  unverifiedIssuer?: true;
  payable?: InvoicePayable | null;
}

export interface ParsedInvoiceSheet extends ParsedInvoice {
  name: string;
}

export class InvoiceSheetsRequiredError extends Error {
  constructor(readonly sheets: ParsedInvoiceSheet[]) {
    super('В счёте несколько товарных листов. Выберите нужные листы для сверки.');
    this.name = 'InvoiceSheetsRequiredError';
  }
}

export function selectInvoiceSheets(
  sheets: readonly ParsedInvoiceSheet[],
  names: readonly string[],
): ParsedInvoice {
  const selected = new Set(names);
  if (!selected.size) throw new Error('Выберите хотя бы один товарный лист счёта.');
  if ([...selected].some((name) => !sheets.some((sheet) => sheet.name === name))) {
    throw new Error('Выбранный лист счёта не найден. Загрузите файл заново.');
  }
  const included = sheets.filter((sheet) => selected.has(sheet.name));
  const omitted = sheets.filter((sheet) => !selected.has(sheet.name));
  if (!included.some((sheet) => sheet.items.length > 0)) {
    throw new Error('На выбранных листах нет распознанных товарных позиций. Исправьте данные счёта.');
  }
  const issuerInns = [...new Set(included.flatMap((sheet) => sheet.issuerInns ?? []))];
  const skippedRows = included.reduce((total, sheet) => total + (sheet.skippedRows ?? 0), 0);
  return {
    ...(included.length === 1 && included[0]?.payable ? { payable: included[0].payable } : included.some((sheet) => sheet.payable !== undefined) ? { payable: null } : {}),
    ...(skippedRows ? { skippedRows } : {}),
    ...(issuerInns.length ? { issuerInns } : {}),
    ...(included.some((sheet) => !sheet.issuerInns?.length) ? { unverifiedIssuer: true } : {}),
    items: included.flatMap((sheet) => sheet.items.map((item) => ({ ...item, sourceSheet: sheet.name }))),
    warnings: [
      ...sheets.flatMap((sheet) => sheet.warnings.map((warning) => `Лист «${sheet.name}»: ${warning}`)),
      ...(omitted.length ? [`Не включены листы: ${omitted.map((sheet) => `«${sheet.name}»`).join(', ')}.`] : []),
    ],
  };
}

class AmbiguousInvoiceHeaderError extends Error {}

const FIXED_HEADER: Header = {
  rowNumber: -1, code: -1, article: 8, name: 12, quantity: 40, unit: 46, price: 47, amount: 67,
};
const CODE_HEADERS = new Set(['код1с', 'код1c', 'кодноменклатуры1с', 'кодноменклатуры1c']);
const FIXED_LAYOUT_WARNING = 'Колонки счёта определены по шаблону поставщика: артикул — I, количество — AO, цена — AV.';

function compact(value: unknown): string {
  return normalizeKey(value).replace(/ё/g, 'е').replace(/[^a-zа-я0-9]/g, '');
}

function sheetRows(sheet: XLSX.WorkSheet): SheetRows {
  const rows = new Map<number, Cells>();
  for (const [address, cell] of Object.entries(sheet)) {
    if (!/^[A-Z]+[1-9][0-9]*$/.test(address) || cell.t === 'z') continue;
    const { r, c } = XLSX.utils.decode_cell(address);
    let row = rows.get(r);
    if (!row) {
      row = new Map<number, XLSX.CellObject>();
      rows.set(r, row);
    }
    row.set(c, cell);
  }
  return [...rows].sort(([left], [right]) => left - right);
}

function findHeader(cells: Cells): Header | null {
  const entries = [...cells].sort(([a], [b]) => a - b).map(([column, cell]) => [column, compact(cell.v)] as const);
  const find = (predicate: (label: string, column: number) => boolean): number =>
    entries.find(([column, label]) => predicate(label, column))?.[0] ?? -1;

  const code = find((label) => CODE_HEADERS.has(label));
  const article = find((label) => label.startsWith('артикул'));
  if (code < 0 && article < 0) return null;

  const quantityHeader = (label: string): boolean => /^(колич|колво)|^(кол|qty|quantity)$/.test(label);
  const quantityRank = (label: string): number => {
    if (/^(?:количество|колво|кол|qty|quantity)$/.test(label)) return 0;
    return /упак|короб|палет|поддон|количествомест|колвомест/.test(label) ? 2 : 1;
  };
  const priceHeader = (label: string): boolean => label.startsWith('цена');
  const amountHeader = (label: string): boolean => {
    const suffix = label.replace(/^(?:сумма|стоимость|стоим|итого|всего)/, '');
    return suffix !== label && !/^(?:итого|всего|втч|втомчисле)*(?:ндс|налог|скид)/.test(suffix);
  };
  const net = (label: string): boolean => /без(?:учета)?(?:ндс|налога)/.test(label);
  const gross = (label: string): boolean => /с(?:учетом|включением)?(?:ндс|налогом)|включаяндс/.test(label);
  const beforeDiscount = (label: string): boolean => /(?:без|до)скид/.test(label);
  const moneyRank = (label: string): number => {
    const discount = /соскид|послескид|учетомскид/.test(label) ? 0 : beforeDiscount(label) ? 2 : 1;
    return (net(label) ? 6 : 0) + discount * 2 + (gross(label) ? 0 : 1);
  };
  const preferred = (predicate: (label: string) => boolean, rank: (label: string) => number) => {
    const candidates = entries.filter(([, label]) => predicate(label));
    const bestRank = Math.min(...candidates.map(([, label]) => rank(label)));
    return candidates.filter(([, label]) => rank(label) === bestRank);
  };
  const quantities = preferred(quantityHeader, quantityRank);
  const prices = preferred(priceHeader, moneyRank);
  const amounts = preferred(amountHeader, moneyRank);
  if (!quantities.length || (!prices.length && !amounts.length)) return null;

  const selected = (candidates: typeof entries, field: string) => {
    if (candidates.length > 1) {
      const columns = candidates.map(([column]) => XLSX.utils.encode_col(column)).join(', ');
      throw new AmbiguousInvoiceHeaderError(`Не удалось однозначно определить поле «${field}» в счёте. Проверьте колонки ${columns} и оставьте одну подходящую колонку.`);
    }
    return candidates[0];
  };
  const quantity = selected(quantities, 'Количество')![0];
  let priceEntry = prices[0];
  let amountEntry = amounts[0];
  if (priceEntry && amountEntry) {
    const priceLabel = priceEntry[1];
    const amountLabel = amountEntry[1];
    // An amount on a different tax or discount basis is not the exact total
    // for the chosen price. Keep the payable basis and derive the other value.
    if (net(priceLabel) !== net(amountLabel)) {
      if (net(priceLabel)) priceEntry = undefined;
      else amountEntry = undefined;
    } else if (beforeDiscount(priceLabel) !== beforeDiscount(amountLabel)) {
      if (beforeDiscount(priceLabel)) priceEntry = undefined;
      else amountEntry = undefined;
    }
  }
  const price = priceEntry ? selected(prices, 'Цена')![0] : -1;
  const amount = amountEntry ? selected(amounts, 'Сумма')![0] : -1;

  return {
    rowNumber: find((label, column) => label === 'пп' || /^№(?:\s*п\s*\/?\s*п)?\.?$/iu.test(normalizeText(cells.get(column)?.v))),
    code,
    article,
    name: find((label) => /^(товар|номенклат|наименование)/.test(label)),
    quantity,
    unit: find((label) => /^(ед(?:иниц[аы])?(?:изм(?:ер(?:ения)?)?)?|unit)$/.test(label)),
    price,
    amount,
  };
}

function identifier(cell: XLSX.CellObject | undefined): string {
  if (cell?.t !== 'n') return cell?.t === 'e' ? '' : normalizeText(cell?.v);
  const value = Number(cell.v);
  const mask = typeof cell.z === 'string' ? cell.z : '';
  // Number formatting can round or use scientific notation. Pure zero masks
  // are the only format that changes how a numeric identifier should be read.
  return /^0+$/.test(mask) && Number.isSafeInteger(value) && value >= 0
    ? String(value).padStart(mask.length, '0')
    : String(value);
}

function invoiceNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = normalizeText(value)
    .replace(/[−–—]/g, '-')
    .replace(/\s*(?:₽|руб(?:лей|ля)?\.?|р\.|шт\.?)$/iu, '')
    .trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?: \d{3})+)(?:[.,]\d+)?$/.test(text)) {
    const grouped = /^([+-]?\d{1,3}([,.])\d{3}(?:\2\d{3})*)([,.])(\d+)$/.exec(text);
    if (!grouped) return null;
    const [, integer, separator, decimalSeparator, decimals] = grouped;
    if (separator === decimalSeparator) return null;
    return parseOptionalNumber(integer!.replaceAll(separator!, '') + '.' + decimals);
  }
  return parseOptionalNumber(text);
}

function invoiceCellNumber(cell: XLSX.CellObject | undefined): number | null {
  return cell?.t === 'e' ? null : invoiceNumber(cell?.v);
}

function invoiceMoneyCell(cell: XLSX.CellObject | undefined, raw: number | null): number | null {
  if (raw === null || cell?.t !== 'n' || typeof cell.z !== 'string') return raw;
  const format = cell.z.replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, '').split(';')[0]!;
  if (!/[#0?]\.00(?![#0?,])/.test(format) || /%|[Ee][+-]/.test(format)) return raw;

  const { n, d } = decimal(raw);
  const cents = ((n < 0n ? -n : n) * 100n + d / 2n) / d;
  return decimalNumber({ n: n < 0n ? -cents : cents, d: 100n });
}

function invoiceUnitPrice(cell: XLSX.CellObject | undefined, quantity: number | null, amount: number | null) {
  const raw = invoiceCellNumber(cell);
  const visible = invoiceMoneyCell(cell, raw);
  if (raw === visible || raw === null || visible === null || quantity === null || amount === null) return visible;

  // Keep extra unit-price precision when it better explains the supplier's stated amount.
  const difference = (price: number) => Math.abs(moneySum([amount, -moneyProduct(quantity, price)]));
  return difference(raw) < difference(visible) ? raw : visible;
}

function isSummary(value: unknown): boolean {
  return /^(?:итого|всего|в том числе|без налога|к оплате|сумма прописью|ндс|подпись|руководитель|главный бухгалтер)(?:[\s:.,]|$)/iu
    .test(normalizeText(value));
}

function parseRows(rows: SheetRows, initialHeader: Header, firstHeaderRow: number): ParsedInvoice {
  const useFixedLayout = firstHeaderRow === -1;
  const items: InvoiceItem[] = [];
  const warnings: string[] = useFixedLayout ? [FIXED_LAYOUT_WARNING] : [];
  let skippedRows = 0;
  let payable: InvoicePayable | null | undefined;
  let header = initialHeader;
  for (const [rowIndex, cells] of rows) {
    const repeatedHeader = useFixedLayout ? null : findHeader(cells);
    if (repeatedHeader) {
      header = repeatedHeader;
      continue;
    }
    const row = rowIndex + 1;
    const code = identifier(cells.get(header.code));
    const article = identifier(cells.get(header.article));
    const name = normalizeText(cells.get(header.name)?.v);
    const unit = normalizeText(cells.get(header.unit)?.v);
    const payableLabel = (value: unknown) => /^(?:(?:итого|всего)\s+)?к\s+оплате[\s:.,]*$/iu.test(normalizeText(value));
    if (rowIndex > firstHeaderRow && items.length && (payableLabel(code) || payableLabel(article) || !code && !article)) {
      const labelColumn = [...cells].find(([, cell]) => payableLabel(cell.v))?.[0];
      if (labelColumn !== undefined) {
        const amounts = [...cells]
          .filter(([column]) => column > labelColumn)
          .flatMap(([, cell]) => {
            const amount = invoiceMoneyCell(cell, invoiceCellNumber(cell));
            return amount === null ? [] : [amount];
          });
        payable = payable === undefined && amounts.length === 1 && amounts[0]! >= 0
          ? { amount: amounts[0]!, row }
          : null;
        continue;
      }
    }
    if (isSummary(code) || isSummary(article) || (!article && !code && isSummary(name))) continue;
    if (compact(article) === 'артикул' || CODE_HEADERS.has(compact(code))) continue;

    const quantityCell = cells.get(header.quantity);
    const priceCell = cells.get(header.price);
    const amountCell = cells.get(header.amount);
    const quantity = invoiceCellNumber(quantityCell);
    const amount = invoiceMoneyCell(amountCell, invoiceCellNumber(amountCell));
    const price = invoiceUnitPrice(priceCell, quantity, amount);
    if (rowIndex < firstHeaderRow && ((!article && !code) || quantity === null)) continue;
    if (!article && !code) {
      if (name) {
        if (!quantityCell && !priceCell && !amountCell) continue;
      } else {
        const rowNumber = identifier(cells.get(header.rowNumber));
        const numbered = /^\d*[1-9]\d*$/.test(rowNumber);
        const hasCostEntry = [priceCell, amountCell].some((cell) => normalizeText(cell?.v) !== '' && !isSummary(cell?.v));
        const hasProductValues = (quantity !== null && (unit !== '' || numbered || hasCostEntry)) ||
          (price !== null && amount !== null);
        if (!hasProductValues) continue;
        const firstNumericColumn = Math.min(header.quantity, ...[header.price, header.amount].filter((column) => column >= 0));
        if ([...cells].some(([column, cell]) => column < firstNumericColumn && isSummary(cell.v))) continue;
      }
      skippedRows++;
      warnings.push(`В строке ${row} счёта отсутствуют артикул и Код 1С. Строка пропущена.`);
      continue;
    }
    if (quantity === null) {
      skippedRows++;
      warnings.push(`В строке ${row} счёта не удалось прочитать количество. Строка пропущена.`);
      continue;
    }
    if (amount === null && (amountCell?.t === 'e' || normalizeText(amountCell?.v))) {
      skippedRows++;
      warnings.push(`В строке ${row} счёта не удалось прочитать сумму. Строка пропущена.`);
      continue;
    }

    if (price === null && amount === null) {
      warnings.push(`В строке ${row} счёта не указаны числовые цена и сумма.`);
    } else if (price === null && priceCell?.v != null) {
      warnings.push(`В строке ${row} счёта не удалось прочитать цену.`);
    }
    items.push({ skuCode: code || null, article, name, quantity, unit: unit || null, price, amount, sourceRow: row });
  }
  return { items, warnings, ...(skippedRows ? { skippedRows } : {}), ...(payable !== undefined ? { payable } : {}) };
}

function hasFixedLayout(rows: SheetRows): boolean {
  return rows.some(([, cells]) => {
    const article = identifier(cells.get(FIXED_HEADER.article));
    const name = normalizeText(cells.get(FIXED_HEADER.name)?.v);
    const unit = normalizeText(cells.get(FIXED_HEADER.unit)?.v);
    const quantity = invoiceNumber(cells.get(FIXED_HEADER.quantity)?.v);
    const price = invoiceNumber(cells.get(FIXED_HEADER.price)?.v);
    const amount = invoiceNumber(cells.get(FIXED_HEADER.amount)?.v);
    return Boolean(article && name && !isSummary(article) && quantity !== null &&
      (price !== null || amount !== null) && (unit || (price !== null && amount !== null)));
  });
}

export function parseInvoiceWorkbook(bytes: ArrayBuffer): ParsedInvoice {
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(bytes, { type: 'array', cellDates: false, cellNF: true });
  } catch {
    throw new Error('Не удалось открыть файл счёта. Проверьте, что это корректный файл Excel (.xlsx или .xls).');
  }

  const sheets: ParsedInvoiceSheet[] = [];
  let firstEmptyResult: ParsedInvoice | null = null;
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const rows = sheetRows(sheet);

    let header: Header | null = null;
    let headerRow = -1;
    for (const [rowIndex, cells] of rows) {
      try {
        header = findHeader(cells);
      } catch (error) {
        if (!(error instanceof AmbiguousInvoiceHeaderError)) throw error;
        const hasOtherRows = rows.some(([index, rowCells]) =>
          index !== rowIndex && [...rowCells.values()].some((cell) => normalizeText(cell.v)));
        if (hasOtherRows) throw new Error(`Лист «${name}»: ${error.message}`);
      }
      if (header) {
        headerRow = rowIndex;
        break;
      }
    }
    if (!header && !hasFixedLayout(rows)) continue;
    const issuerInns = readInvoiceIssuerInns(rows
      .filter(([index]) => headerRow < 0 || index < headerRow)
      .map(([, cells]) => [...cells].sort(([left], [right]) => left - right)
        .map(([, cell]) => normalizeText(cell.v))));
    const result = {
      ...parseRows(rows, header ?? FIXED_HEADER, headerRow),
      ...(issuerInns.length ? { issuerInns } : {}),
    };
    if (result.items.length > 0 || result.warnings.length > 0) sheets.push({ name, ...result, ...(result.payable ? { payable: { ...result.payable, sheet: name } } : {}) });
    firstEmptyResult ??= result;
  }
  if (sheets.length > 1) throw new InvoiceSheetsRequiredError(sheets);
  if (sheets.length === 1 && sheets[0]!.items.length > 0) {
    const { name, ...invoice } = sheets[0]!;
    return invoice;
  }

  if (firstEmptyResult) {
    const detail = (sheets[0] ?? firstEmptyResult).warnings.find((warning) => warning !== FIXED_LAYOUT_WARNING);
    throw new Error('В файле счёта не удалось прочитать ни одной товарной строки.' + (detail ? ' ' + detail : ''));
  }
  throw new Error('Не удалось определить колонки счёта. Нужны артикул или Код 1С, количество и цена или сумма.');
}
