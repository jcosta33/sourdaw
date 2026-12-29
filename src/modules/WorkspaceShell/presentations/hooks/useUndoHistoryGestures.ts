import { type KeyboardEvent, type MouseEvent, type PointerEvent, useEffect, useRef } from 'react';

import { openUndoHistory } from '../../useCases/togglePanel/panelToggles/openUndoHistory';

/** How long a press has to be held before it opens the history instead of stepping it. */
const HOLD_MS = 500;

/** Which of the two keys an event came from, by the mark the key carries. */
const readHistoryKey = (target: EventTarget): 'undo' | 'redo' => {
    if (target instanceof Element && target.closest('[data-history-key="redo"]') !== null) {
        return 'redo';
    }
    return 'undo';
};

/**
 * The ways into the undo history from the undo and redo keys: right-click, the menu key, Shift+F10 and a held
 * press. `consumeHold` says whether a click is the release of a hold, which must not step the history too.
 */
export const useUndoHistoryGestures = () => {
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const heldRef = useRef(false);

    const cancelHold = (): void => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    };

    useEffect(
        () => () => {
            if (timerRef.current !== null) {
                clearTimeout(timerRef.current);
            }
        },
        []
    );

    return {
        keyHandlers: {
            onContextMenu: (event: MouseEvent): void => {
                event.preventDefault();
                cancelHold();
                openUndoHistory();
            },
            onKeyDown: (event: KeyboardEvent): void => {
                if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
                    event.preventDefault();
                    openUndoHistory({ openedFrom: readHistoryKey(event.target) });
                }
            },
            onPointerDown: (event: PointerEvent): void => {
                heldRef.current = false;
                cancelHold();
                // A Control-click on macOS is a right-click, which opens the history by itself.
                if (event.button !== 0 || event.ctrlKey) {
                    return;
                }
                timerRef.current = setTimeout(() => {
                    heldRef.current = true;
                    openUndoHistory();
                }, HOLD_MS);
            },
            onPointerUp: cancelHold,
            onPointerLeave: cancelHold,
            onPointerCancel: cancelHold,
        },
        consumeHold: (event: MouseEvent): boolean => {
            // A click from the keyboard reports no press count, so no hold lies behind it.
            const held = heldRef.current && event.detail > 0;
            heldRef.current = false;
            return held;
        },
    };
};
