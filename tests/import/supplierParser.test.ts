import { describe, expect, it } from 'vitest';
import { parseSupplierWorkbook } from '../../src/import/supplierParser';
import {
  buildSupplierFixture,
  buildWorkbook,
} from '../fixtures/workbookBuilders';

describe('parseSupplierWorkbook', () => {
  it.each(['xls', 'xlsx'] as const)(
    'parses grouped %s reports and aggregates supplier + SKU',
    (bookType) => {
      const result = parseSupplierWorkbook(buildSupplierFixture(bookType));
      const item = result.data?.history.find(
        (line) =>
          line.supplier === 'ИП Баранов Роман Борисович' &&
          line.skuCode === 'SKU1',
      );

      expect(result.fatal).toBe(false);
      expect(item?.purchaseQty).toBe(5);
      expect(item?.purchaseAmount).toBe(550);
      expect(item?.weightedUnitCost).toBe(110);
    },
  );

  it('supports flat supplier layout and ignores total rows', () => {
    const result = parseSupplierWorkbook(
      buildWorkbook([
        [
          'Поставщик',
          'Код номенклатуры',
          'Товар',
          'Кол-во',
          'Сумма',
          'Единица',
        ],
        ['ИП Баранов Роман Борисович', 'SKU1', 'Товар 1', 2, 200, 'шт'],
        ['ИП Баранов Роман Борисович', 'SKU1', 'Товар 1', 1, 100, 'шт'],
        ['Всего', null, null, 3, 300, null],
      ]),
    );

    expect(result.data?.history).toHaveLength(1);
    expect(result.data?.history[0]?.purchaseQty).toBe(3);
  });

  it('keeps coded products whose names start like a subtotal without treating uncoded totals as suppliers', () => {
    const supplier = 'ИП Баранов Роман Борисович';
    const result = parseSupplierWorkbook(buildWorkbook([
      ['Поставщик', 'Код', 'Товар', 'Количество', 'Сумма', 'Единица'],
      [supplier, '000125', 'Всего для уборки, набор', 2, 200, 'шт'],
      ['Всего по поставщику', null, null, 2, 200, null],
      [null, '000126', 'Итоговый комплект крепежа', 1, 150, 'шт'],
    ]));

    expect(result.data?.suppliers).toEqual([supplier]);
    expect(result.data?.history).toMatchObject([
      { supplier, skuCode: '000125', skuName: 'Всего для уборки, набор', purchaseQty: 2, weightedUnitCost: 100 },
      { supplier, skuCode: '000126', skuName: 'Итоговый комплект крепежа', purchaseQty: 1, weightedUnitCost: 150 },
    ]);
  });

  it('warns about multiple suppliers for one SKU and conflicting units', () => {
    const result = parseSupplierWorkbook(
      buildWorkbook([
        [
          'Контрагент',
          'Код',
          'Номенклатура',
          'Количество',
          'Стоимость',
          'Ед. изм.',
        ],
        ['ИП Баранов Роман Борисович', 'SKU1', 'Товар 1', 2, 200, 'шт'],
        ['ИП Баранов Роман Борисович', 'SKU1', 'Товар 1', 1, 100, 'уп'],
        ['ИП Никишин Андрей Николаевич', 'SKU1', 'Товар 1', 1, 120, 'шт'],
      ]),
    );

    expect(result.issues.map((issue) => issue.code)).toContain('MIXED_UNITS');
    expect(result.issues.map((issue) => issue.code)).toContain(
      'MULTIPLE_SUPPLIERS',
    );
    expect(
      result.data?.history.find(
        (line) => line.supplier === 'ИП Баранов Роман Борисович',
      )?.unit,
    ).toBeNull();
  });
});
