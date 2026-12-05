import { useContext, useId } from 'react';
import { StoreContext } from '../../app/appStore';
import { getTransferAmountFilter } from '../../domain/rebalancing';
import { applyTransferCondition, type TransferConditionChange } from '../../domain/rebalancing/transferConditions';
import { BrandIcon } from '../../components/BrandIcon';
import { AppBoxQuantityInput } from '../../components/AppBoxQuantityInput';
import { Input, Select } from '../../components/ui';
import { QuantityInput } from '../../components/QuantityInput';
import type { RebalanceConfig } from '../../domain/rebalancing';

const receiverTarget = { kind: 'transfer-condition', field: 'receiverPct' } as const;

export function ConditionsPanel({
  config,
  onChange,
  onConditionChange,
}: {
  config: RebalanceConfig;
  onChange: (config: RebalanceConfig) => void | Promise<void>;
  onConditionChange?: (change: TransferConditionChange) => void | Promise<void>;
}) {
  const filter = getTransferAmountFilter(config);
  const stockException = config.stockAmountException ?? {
    enabled: false,
    multiplier: 2 as const,
  };
  const stockGroup = useId();
  const stockHelp = `${stockGroup}-help`;
  const receiverId = useId();
  const shared = useContext(StoreContext)?.shared;
  const changeCondition = (change: TransferConditionChange) => onConditionChange
    ? onConditionChange(change)
    : onChange(applyTransferCondition(config, change));
  return (
    <>
      <section className="panel">
        <h2>Условия перемещений</h2>
        <p>
          Сумма перемещения SKU рассчитывается по справочной цене MIN/MAX. При
          включённом фильтре неизвестная цена исключает строку, если для неё
          не действует исключение по остатку.
        </p>
        <div className="rebalance-fields">
          <label>
            Получатель
            <Select
              aria-label="Получатель"
              value={config.recipientTrigger}
              onChange={(e) =>
                changeCondition({ field: 'recipientTrigger', value: e.target.value as RebalanceConfig['recipientTrigger'] })
              }
            >
              <option value="BELOW_MIN">Остаток строго ниже Min</option>
              <option value="BELOW_MAX">Остаток ниже Max</option>
            </Select>
          </label>
          {shared?.quantityEditor ? <div>
            <label htmlFor={receiverId}>Цель получателя от Min до Max</label>
            <AppBoxQuantityInput id={receiverId} aria-label="Цель получателя" inputType="range"
              step={5} min={0} max={100} value={config.receiverPct} address={receiverTarget}
              editor={shared.quantityEditor} busy={shared.quantityBusy?.(receiverTarget) ?? false} />
          </div> : <label>
            Цель получателя: {config.receiverPct}% от Min до Max
            <Input
              aria-label="Цель получателя"
              type="range"
              step={5}
              min="0"
              max="100"
              value={config.receiverPct}
              onChange={(e) =>
                changeCondition({ field: 'receiverPct', value: Number(e.target.value) })
              }
            />
          </label>}
        </div>
        <p className="condition-target-help">
          Цель получателя: 0% — довести до MIN, 50% — до середины между MIN и
          MAX, 100% — до MAX.
        </p>
        <p>
          Донор отдаёт только физический излишек сверх Max. Принятый вход не
          становится источником для нового перемещения.
          Расчёт сначала стремится полностью закрыть больше получателей, затем
          сократить число отправок и сохранить больший запас доноров относительно Max.
        </p>
        <div className="rebalance-fields">
          <div>
            <label className="checkbox-control">
              <input
                type="checkbox"
                checked={filter.enabled}
                onChange={(e) =>
                  changeCondition({ field: 'transferMinimumEnabled', value: e.target.checked })
                }
              />
              Минимальная сумма SKU в перемещении
            </label>
            <label>
              Порог, ₽ {filter.enabled ? '' : '· не применяется'}
              <QuantityInput
                quantityAddress={{ kind: 'transfer-minimum' }}
                aria-label="Порог суммы SKU"
                value={filter.threshold}
                onCommit={(threshold) =>
                  onChange({
                    ...config,
                    transferAmountFilter: { ...filter, threshold },
                  })
                }
                saveErrorMessage="Порог не сохранён. Повторите ввод."
                invalidValueMessage="Введите неотрицательный порог."
              />
            </label>
          </div>
          <div className="stock-amount-condition">
            <label className="checkbox-control">
              <input
                type="checkbox"
                checked={stockException.enabled}
                aria-describedby={stockHelp}
                onChange={(e) =>
                  changeCondition({ field: 'stockExceptionEnabled', value: e.target.checked })
                }
              />
              Остаток
            </label>
            <fieldset
              className="stock-multiplier"
              disabled={!stockException.enabled}
            >
              <legend className="sr-only">Кратность максимума</legend>
              {([2, 3] as const).map((multiplier) => (
                <label key={multiplier}>
                  <input
                    className="sr-only"
                    type="radio"
                    name={stockGroup}
                    checked={stockException.multiplier === multiplier}
                    onChange={() =>
                      changeCondition({ field: 'stockExceptionMultiplier', value: multiplier })
                    }
                  />
                  <BrandIcon name="check" />
                  ×{multiplier}
                </label>
              ))}
            </fieldset>
            <p id={stockHelp}>
              Если остаток донора за вычетом принятых исходящих перемещений
              строго выше выбранной кратности Max, рублёвый порог для этого SKU
              и донора пропускается.
            </p>
          </div>
        </div>
        <p>
          Количество одного SKU × цена MIN/MAX проверяется отдельно для каждого
          направления «донор → получатель». Сумма должна быть не ниже порога;
          равенство допускается. Разные SKU, доноры и получатели не
          складываются. Строки ниже порога исключаются, кроме подходящих
          под условие «Остаток». После принятия недостающий до MAX остаток
          остаётся в потребности на закупку.
        </p>
      </section>
    </>
  );
}
