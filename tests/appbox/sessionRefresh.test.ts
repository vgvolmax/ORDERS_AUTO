import { expect, it, vi } from 'vitest';
import { createSessionRefresh } from '../../src/appbox/sessionRefresh';

it('combines notifications from polling, AppBox and two local saves into a single refresh', async () => {
  const headRequest = vi.fn(async () => {});
  const refresh = createSessionRefresh(headRequest);
  await Promise.all([
    refresh('poll'), refresh('work'), refresh('confirmed-work'), refresh('confirmed-work'),
  ]);
  expect(headRequest).toHaveBeenCalledTimes(1);
  expect(headRequest).toHaveBeenCalledWith(new Set(['poll', 'work', 'confirmed-work']));
});

it('keeps new work and catalog notifications received during the active refresh', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const headRequest = vi.fn(async () => {});
  headRequest.mockReturnValueOnce(gate);
  const refresh = createSessionRefresh(headRequest);
  const first = refresh('poll');
  await Promise.resolve();
  const second = refresh('work');
  const third = refresh('source');
  expect(headRequest).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, second, third]);
  expect(headRequest.mock.calls).toEqual([[new Set(['poll'])], [new Set(['work', 'source'])]]);
});
