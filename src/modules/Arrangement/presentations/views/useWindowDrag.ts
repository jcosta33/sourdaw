import { useEffect, useRef } from 'react';

import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';

type WindowDrag = {
    onMove: (event: MouseEvent) => void;
    /** The pointer was released. */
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

    const start = ({ onMove, onRelease, onCancel }: WindowDrag): void => {
        cancel();

        const abandon = (): void => {
            detach();
            onCancel();
        };
        const handleMouseUp = (): void => {
            detach();
            onRelease();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                abandon();
            }
        };
        const unregister = registerTimelineGestureCanceler(() => {
            abandon();
            return true;
        });
        const detach = (): void => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', handleMouseUp);
            window.removeEventListener('blur', abandon);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            unregister();
            abandonRef.current = null;
            detachRef.current = null;
        };

        abandonRef.current = abandon;
        detachRef.current = detach;
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', handleMouseUp);
        window.addEventListener('blur', abandon);
        document.addEventListener('visibilitychange', handleVisibilityChange);
    };

    return { start, cancel, isDragging: (): boolean => abandonRef.current !== null };
};
