import { INITIAL_DRAG_STATE, type DragState } from './pianoRollConstants';

type GestureAbortInputs = {
    dragRef: { current: DragState };
    pendingStampRef: { current: unknown };
    rubberBandRef: { current: unknown };
    dragPreviewRef: { current: unknown };
    drawPreviewRef: { current: unknown };
    auditionRef: { current: (() => void) | null };
    draw: () => void;
};

/**
 * Whether this runtime is macOS, where Ctrl+left-click is a context-menu
 * gesture. Other platforms (and an unavailable/empty platform string) keep it
 * as an ordinary primary press.
 */
function isMacPlatform(): boolean {
    return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
}

/**
 * A context-menu press (or its later contextmenu event) abandons an armed
 * primary gesture so the primary release cannot commit it. Idle presses stay
 * redraw-free; paint keeps its state because its notes are already written
 * and mouseup owns the Paint N notes undo entry.
 */
export function abandonArmedPrimaryGesture(inputs: GestureAbortInputs): void {
    if (inputs.dragRef.current.mode === 'none' || inputs.dragRef.current.mode === 'paint') {
        return;
    }
    inputs.pendingStampRef.current = null;
    inputs.rubberBandRef.current = null;
    inputs.dragPreviewRef.current = null;
    inputs.drawPreviewRef.current = null;
    if (inputs.auditionRef.current) {
        inputs.auditionRef.current();
        inputs.auditionRef.current = null;
    }
    inputs.dragRef.current = INITIAL_DRAG_STATE;
    inputs.draw();
}

/** Starts a primary pointer gesture, abandoning any other armed gesture first. */
export function ensurePrimaryPointerGesture(
    event: { button: number; ctrlKey: boolean },
    inputs: GestureAbortInputs
): boolean {
    const primaryPress = event.button === 0 && !(event.ctrlKey && isMacPlatform());
    if (!primaryPress) {
        abandonArmedPrimaryGesture(inputs);
    }
    return primaryPress;
}
