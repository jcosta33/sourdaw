import { type FocusEvent, type PointerEvent, useEffect, useState } from 'react';

import { type CrustKnobGestures, type CrustSetParam } from '../components/CrustKnob';
import {
    createCrustFaderDrag,
    type CrustFaderRange,
    type CrustFaderWriter,
    type CrustFineDrag,
    fineDrag,
} from '../helpers/crustFaderDrag';

/** The width of the slider's thumb box, which its travel is short of the slider by. */
const THUMB_WIDTH = 16;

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
            if (event.target === window) {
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

/** A Ctrl or Cmd press takes the drag from the slider, so it can move the level finely. */
function takeFinePress(event: PointerEvent<HTMLDivElement>, options: FaderOptions): CrustFineDrag | null {
    const modified = event.metaKey || event.ctrlKey;
    if (!modified || event.button !== 0 || event.target instanceof HTMLInputElement) {
        return null;
    }
    event.preventDefault();
    event.stopPropagation();
    const surface = event.currentTarget;
    const travel = surface.getBoundingClientRect().width - THUMB_WIDTH;
    if (travel <= 0) {
        return null;
    }
    surface.querySelector<HTMLElement>('[role="slider"]')?.focus();
    surface.setPointerCapture(event.pointerId);
    return fineDrag(event.clientX, options.value, travel, options);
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
                drag.press(event.pointerId, takeFinePress(event, options));
            },
            onPointerMove: (event: PointerEvent<HTMLDivElement>): void =>
                drag.moveFine(event.pointerId, event.clientX, options, writer),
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
