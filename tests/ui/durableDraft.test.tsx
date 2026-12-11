import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useDurableDraft } from '../../src/app/useDurableDraft';

it('shows the latest confirmed value after the optimistic write has settled', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { result, rerender } = renderHook(
    ({ confirmed }) => useDurableDraft(confirmed, 'session', () => pending),
    { initialProps: { confirmed: 'old' } },
  );
  act(() => { void result.current[1]('local'); });
  rerender({ confirmed: 'server' });
  expect(result.current[0]).toBe('local');
  await act(async () => { release(); await pending; });
  expect(result.current[0]).toBe('server');
});
