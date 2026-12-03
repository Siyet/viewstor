import type { StandaloneMcpSettings } from '../types/connection';

export type StandaloneMcpSetting = NonNullable<StandaloneMcpSettings['allowAddConnection']>;

export interface StandaloneMcpSettingsState {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * Synchronize explicit VS Code user settings without touching a hand-edited standalone config.
 * A persistent marker distinguishes Reset Setting from a value that was never explicit, including
 * across extension reloads. It is cleared only after the safe default was persisted successfully.
 */
export function createStandaloneMcpSettingsSync<T = StandaloneMcpSetting>(
  write: (value: T) => boolean,
  state: StandaloneMcpSettingsState,
  setting: { marker: string; resetValue: T },
): (value: T | undefined) => Promise<void> {
  const { marker, resetValue } = setting;
  return async value => {
    if (value !== undefined) {
      if (write(value)) await state.update(marker, true);
      return;
    }
    if (state.get(marker) !== true) return;
    if (!write(resetValue)) return;
    await state.update(marker, undefined);
  };
}
