import { useEffect, useRef } from 'react';

import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';
import { createDragTracker } from '#/utils/UI/dragThreshold';

import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';

type WindowDrag = {
    startClientX: number;
    /** `deltaPx` is null where the item keeps its values: see `createDragTracker`. */
    onMove: (deltaPx: number | null) => void;
    /** The primary button was released. */
    onRelease: () => void;
    /** The drag was abandoned, so nothing may be written. */
    onCancel: () => void;
};

/**
 * A mouse drag followed on the window. Escape, a window blur, a hidden page, `cancel` and a second
 * start all end it without a release; an unmount only detaches it.
 */
export const useWindowDrag = () => {
    /** Ends the drag in flight without a release; null when there is none. */
    const abandonRef = useRef<(() => void) | null>(null);
    const detachRef = useRef<(() => void) | null>(null);

    useEffect(() => () => detachRef.current?.(), []);

    const cancel = (): boolean => {
        if (!abandonRef.current) {
            return false;
        }
        abandonRef.current();
        return true;
    };

    const start = ({ startClientX, onMove, onRelease, onCancel }: WindowDrag): void => {
        cancel();
        const readDelta = createDragTracker(startClientX);

        const abandon = (): void => {
            detach();
            onCancel();
        };
        const handleMouseMove = (event: MouseEvent): void => {
            onMove(readDelta(event.clientX));
        };
        const handleMouseUp = (event: MouseEvent): void => {
            if (event.button !== 0) {
                return;
            }
            detach();
            onRelease();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                abandon();
            }
        };
        // Heard before anything else, since the focus may sit where the global shortcuts leave keys
        // alone, and the Escape that ends a drag must close nothing besides.
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (!isPlainEscapePress(event) || event.isComposing) {
                return;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
            abandon();
        };
        // The open virtual keyboard takes Escape before this hook can and cancels through here.
        const unregister = registerTimelineGestureCanceler(() => {
            abandon();
            return true;
        });
        const detach = (): void => {
            window.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
            window.removeEventListener('blur', abandon);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            unregister();
            abandonRef.current = null;
            detachRef.current = null;
        };

        abandonRef.current = abandon;
        detachRef.current = detach;
        window.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        window.addEventListener('blur', abandon);
        document.addEventListener('visibilitychange', handleVisibilityChange);
    };

    return { start, cancel, isDragging: (): boolean => abandonRef.current !== null };
};
