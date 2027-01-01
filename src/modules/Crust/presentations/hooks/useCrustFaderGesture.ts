import { type FocusEvent, type PointerEvent, useEffect, useState } from 'react';

import { type CrustKnobGestures, type CrustSetParam } from '../components/CrustKnob';
import {
    createCrustFaderDrag,
    type CrustFaderRange,
    type CrustFaderWriter,
    type CrustRelativeDrag,
    FINE_DRAG_SHARE,
    PLAIN_DRAG_SHARE,
    relativeDrag,
} from '../helpers/crustFaderDrag';

/** The width of the shared fader's thumb box, which its travel is short of the slider by. */
const THUMB_WIDTH = 28;

type FaderOptions = CrustFaderRange & {
    param: 'gain' | 'ceiling';
    value: number;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
};

/** Cancels a drag that the window takes the focus from, or that the fader leaves the panel in. */
function useCancelWhenTheFaderOrWindowGoes(drag: ReturnType<typeof createCrustFaderDrag>): void {
    useEffect(() => {
        function handleWindowBlur(event: Event): void {
            // The window's own blur alone: an element's blur passes through here too, on its way down.
            if (event.target === event.currentTarget) {
                drag.cancel();
            }
        }
        // Capture, so that this runs before the slider settles its own gesture on the same blur.
        window.addEventListener('blur', handleWindowBlur, true);
        return () => {
            window.removeEventListener('blur', handleWindowBlur, true);
            drag.cancel();
        };
    }, [drag]);
}

/** A press on the cap, or in the box that opens on it, is the slider's own. */
function isOnCap(target: EventTarget): boolean {
    return target instanceof Element && target.closest('[role="slider"]') !== null;
}

/**
 * The slider would jump to wherever its track is pressed, so a press off the cap is taken from it and drags the
 * level from where it stood. A Ctrl or Cmd press anywhere is taken too, to move the level finely. While a value
 * is being typed, such a press only takes what was typed.
 */
function takeRelativePress(event: PointerEvent<HTMLDivElement>, options: FaderOptions): CrustRelativeDrag | null {
    const isFine = event.metaKey || event.ctrlKey;
    if (event.button !== 0 || event.target instanceof HTMLInputElement || (!isFine && isOnCap(event.target))) {
        return null;
    }
    event.preventDefault();
    event.stopPropagation();
    const surface = event.currentTarget;
    const cap = surface.querySelector<HTMLElement>('[role="slider"]');
    const isTyping = surface.querySelector('[data-pending-edit]') !== null;
    // Focus leaving the typed-value box is what takes its text.
    cap?.focus({ preventScroll: true, focusVisible: false });
    const travel = surface.getBoundingClientRect().width - THUMB_WIDTH;
    if (isTyping || travel <= 0) {
        return null;
    }
    surface.setPointerCapture(event.pointerId);
    const share = isFine ? FINE_DRAG_SHARE : PLAIN_DRAG_SHARE;
    return relativeDrag({ x: event.clientX, value: options.value }, travel, options, share);
}

/**
 * Binds a fader's gestures to the slider and to the box around it, whose capture handlers run before the
 * slider settles a gesture on a cancel, a lost capture or a lost focus.
 */
export function useCrustFaderGesture(options: FaderOptions) {
    const { param, value, setParam, gestures } = options;
    const [drag] = useState(createCrustFaderDrag);
    useCancelWhenTheFaderOrWindowGoes(drag);

    const writer: CrustFaderWriter = {
        acquire: () => gestures.authority(param).acquire(drag.cancel),
        isCurrent: (token) => gestures.authority(param).isCurrent(token),
        set: (next, transient) => setParam(param, next, transient),
        cancel: () => gestures.cancel(param),
    };
    const loseSliding = (event: PointerEvent<HTMLDivElement>): void => drag.loseSliding(event.pointerId);

    return {
        slider: {
            onValueChange: ([next = value]: number[]) => drag.preview(next, writer),
            onValueCommit: ([next = value]: number[]) => drag.commit(next, writer),
        },
        surface: {
            onPointerDownCapture(event: PointerEvent<HTMLDivElement>): void {
                drag.restart();
                drag.press(event.pointerId, takeRelativePress(event, options));
            },
            onPointerMove: (event: PointerEvent<HTMLDivElement>): void =>
                drag.moveRelative(event.pointerId, event.clientX, options, writer),
            onPointerUpCapture: (event: PointerEvent<HTMLDivElement>): void => drag.release(event.pointerId, writer),
            onPointerCancelCapture: loseSliding,
            onLostPointerCaptureCapture: loseSliding,
            onBlurCapture(event: FocusEvent<HTMLDivElement>): void {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    drag.cancel();
                }
            },
            onKeyDownCapture: drag.restart,
        },
    };
}
