import { useEffect, useRef } from 'react';

import type { useLaneDragSession } from '../../../hooks/useLaneDragSession';

type DragControls = Pick<ReturnType<typeof useLaneDragSession>, 'hasActiveDrag' | 'cancelDrag'>;

export const useChordDragMenu = (drag: DragControls) => {
    const mouseDragRef = useRef(false);
    const suppressMenuRef = useRef(false);

    useEffect(() => {
        const clear = (): void => {
            suppressMenuRef.current = false;
        };
        window.addEventListener('blur', clear);
        window.addEventListener('pointerdown', clear, true);
        return () => {
            window.removeEventListener('blur', clear);
            window.removeEventListener('pointerdown', clear, true);
        };
    }, []);

    return {
        markPointer: (pointerType: string): void => {
            mouseDragRef.current = pointerType === 'mouse';
        },
        handleMouseDown: (event: Pick<MouseEvent, 'button' | 'buttons'>): void => {
            if (event.button === 2 && (event.buttons & 1) !== 0 && mouseDragRef.current && drag.hasActiveDrag()) {
                suppressMenuRef.current = true;
                drag.cancelDrag();
            }
        },
        consumeSuppression: (): boolean => {
            const suppressed = suppressMenuRef.current;
            suppressMenuRef.current = false;
            return suppressed;
        },
    };
};
