import { type MouseEvent } from 'react';

/** A drag the context menu has to settle with. */
export type MenuRivalDrag = {
    hasMoved: () => boolean;
    /** Gives the drag up without an edit, if there is one. */
    end: () => void;
};

/** A moved drag keeps the menu shut. An unmoved one is a long press asking for the menu, and ends. */
export function openUnlessDragged(
    event: MouseEvent<HTMLElement>,
    drags: readonly MenuRivalDrag[],
    open: (event: MouseEvent<HTMLElement>) => void
): void {
    if (drags.some((drag) => drag.hasMoved())) {
        event.preventDefault();
        return;
    }
    for (const drag of drags) {
        drag.end();
    }
    open(event);
}
