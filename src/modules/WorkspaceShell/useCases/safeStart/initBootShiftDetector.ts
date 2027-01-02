import { bootShiftStore } from '../../stores/bootShiftStore';

let initialized = false;

/** Capture a held Shift key from earliest boot until the safe-start gate consumes it. */
export function initBootShiftDetector(): void {
    if (initialized || typeof window === 'undefined') {
        return;
    }
    initialized = true;
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Shift' || event.shiftKey) {
            bootShiftStore.set(true);
        }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
}
