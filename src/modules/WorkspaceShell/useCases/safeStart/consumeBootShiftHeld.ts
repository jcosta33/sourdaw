import { bootShiftStore } from '../../stores/bootShiftStore';

/** Read and clear any Shift key held during startup so subsequent opens behave normally. */
export function consumeBootShiftHeld(): boolean {
    const held = bootShiftStore.value === true;
    bootShiftStore.set(false);
    return held;
}
