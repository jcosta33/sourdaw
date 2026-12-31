import { type KeyboardEvent, type MouseEvent, type RefObject, useRef, useState } from 'react';

import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type StripMenuAnchor, stripMenuAnchorFromKey } from './menuKeyboard';

export type StripMenu = {
    position: StripMenuAnchor | null;
    menuRef: RefObject<HTMLDivElement | null>;
    close: () => void;
    openAtPointer: (event: MouseEvent<HTMLElement>) => void;
    /** Opens for a context menu key pressed on the strip, and says whether it did. */
    openFromKey: (event: KeyboardEvent<HTMLElement>) => boolean;
    /** Opens at a place the caller worked out, for a key pressed on a control inside the strip. */
    openAt: (anchor: StripMenuAnchor) => void;
};

/** Where a strip's own menu stands, opened by the pointer or the keyboard. */
export function useStripMenu(): StripMenu {
    const [position, setPosition] = useState<StripMenuAnchor | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const close = (): void => setPosition(null);
    useContextMenuDismiss(menuRef, close);

    const openAtPointer = (event: MouseEvent<HTMLElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        setPosition({ x: event.clientX, y: event.clientY, keyboardOpen: false });
    };

    const openFromKey = (event: KeyboardEvent<HTMLElement>): boolean => {
        const anchor = stripMenuAnchorFromKey(event);
        if (!anchor) {
            return false;
        }
        setPosition(anchor);
        return true;
    };

    return { position, menuRef, close, openAtPointer, openFromKey, openAt: setPosition };
}
